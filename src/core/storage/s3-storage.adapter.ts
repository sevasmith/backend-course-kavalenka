import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { OnModuleDestroy } from '@nestjs/common';
import { Readable } from 'node:stream';

import { sizeCheckedStream } from './size-checked-stream';
import { s3WriteTimeoutMs } from './storage.types';
import type {
  SizedStream,
  StorageAdapter,
  StorageDeleteResult,
  StorageListResult,
  StorageObjectInfo,
  StorageReadResult,
  StorageWriteData,
  StorageWriteResult,
} from './storage.types';

/**
 * A missing key: `NoSuchKey` for GET, `NotFound` for HEAD. Checked by name,
 * not by the 404 status: a missing bucket (`NoSuchBucket`) is a 404 too,
 * but it means broken storage, not a missing object.
 *
 * HEAD responses have no body, so a missing bucket also comes back as
 * `NotFound` there. `delete()` can't tell the two apart; `read()` can.
 */
const isNotFound = (error: unknown): boolean => {
  const { name } = (error ?? {}) as { name?: string };
  return name === 'NoSuchKey' || name === 'NotFound';
};

/**
 * `s3-storage`: keeps objects in an S3-compatible bucket (AWS S3, MinIO).
 * Used in production (task.md), since every API instance sees the same
 * bucket.
 *
 * The key is used as the S3 object key as is. S3 keys are flat names, not
 * paths, so `../` cannot escape the bucket.
 */
export class S3StorageAdapter implements StorageAdapter, OnModuleDestroy {
  constructor(
    private readonly client: S3Client,
    private readonly bucket: string,
  ) {}

  async read(key: string): Promise<StorageReadResult> {
    if (!key) {
      return { status: 'not_found' };
    }

    try {
      const { Body, ContentLength } = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      // In Node.js the body is a `Readable` (an HTTP response stream).
      // Anything else means the SDK answered in a way we can't stream.
      if (!(Body instanceof Readable)) {
        return { status: 'unavailable' };
      }
      return { status: 'found', stream: Body, size: ContentLength };
    } catch (error) {
      return isNotFound(error)
        ? { status: 'not_found' }
        : { status: 'unavailable' };
    }
  }

  /**
   * One `PutObject`. S3 stores an object only when all of its bytes arrived,
   * so a failed upload never leaves a partial object. `ContentLength` is
   * always sent: the SDK can't measure a stream, and S3 uses it to notice a
   * cut-off body. The timeout grows with the size: the client's own one would
   * cut off a large upload that is still making progress.
   *
   * Retries: a `Buffer` is sent again by the SDK (`S3_MAX_ATTEMPTS`). A
   * stream can be read only once, and the SDK knows it: its retry step throws
   * the first error at once when the body is a `Readable` (and prints "a
   * non-retryable streaming request"). So the caller tries again with a new
   * stream; for a saved result that is the next run of the save worker.
   */
  async write(
    key: string,
    data: StorageWriteData,
  ): Promise<StorageWriteResult> {
    if (!Buffer.isBuffer(data)) {
      return this.writeStream(key, data);
    }
    if (!key) {
      return { status: 'unavailable' };
    }

    try {
      await this.client.send(this.putCommand(key, data, data.length), {
        requestTimeout: s3WriteTimeoutMs(data.length),
      });
      return { status: 'written' };
    } catch {
      return { status: 'unavailable' };
    }
  }

  /**
   * The SDK pipes the body into the request and does not notice when the body
   * fails: the request would wait for the missing bytes until the timeout.
   * So a failed body aborts the request, and so does any other failure, or
   * the unfinished upload would keep its connection.
   */
  private async writeStream(
    key: string,
    { stream, size }: SizedStream,
  ): Promise<StorageWriteResult> {
    const upload = new AbortController();
    const body = sizeCheckedStream({ stream, size });
    body.on('error', () => upload.abort());
    let written = false;

    try {
      if (!key) {
        return { status: 'unavailable' };
      }
      await this.client.send(this.putCommand(key, body, size), {
        requestTimeout: s3WriteTimeoutMs(size),
        abortSignal: upload.signal,
      });
      // `false` when the server answered before the whole file was read and
      // its size checked: then it can't have stored the file.
      written = body.writableFinished;
      return { status: written ? 'written' : 'unavailable' };
    } catch {
      return { status: 'unavailable' };
    } finally {
      if (!written) {
        upload.abort();
      }
      body.destroy();
      stream.destroy();
    }
  }

  private putCommand(
    key: string,
    body: Buffer | Readable,
    size: number,
  ): PutObjectCommand {
    return new PutObjectCommand({
      Bucket: this.bucket,
      Key: key,
      Body: body,
      ContentLength: size,
    });
  }

  /**
   * S3 `DeleteObject` succeeds whether or not the key exists, so it can't
   * tell `found` from `not_found`. A `HeadObject` first answers that. It
   * costs one more request, which is fine: deletion runs in a background
   * worker (1.6), not while a user waits.
   */
  async delete(key: string): Promise<StorageDeleteResult> {
    if (!key) {
      return { status: 'not_found' };
    }

    try {
      await this.client.send(
        new HeadObjectCommand({ Bucket: this.bucket, Key: key }),
      );
    } catch (error) {
      return isNotFound(error)
        ? { status: 'not_found' }
        : { status: 'unavailable' };
    }

    try {
      await this.client.send(
        new DeleteObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      return { status: 'found' };
    } catch {
      return { status: 'unavailable' };
    }
  }

  /**
   * `ListObjectsV2` returns at most 1000 keys per call, so it follows
   * `NextContinuationToken` until the last page. A failure on any page
   * makes the whole result `unavailable`: a partial list must not look
   * like the full one.
   */
  async list(prefix: string): Promise<StorageListResult> {
    const objects: StorageObjectInfo[] = [];
    let token: string | undefined;

    try {
      do {
        const page = await this.client.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            ContinuationToken: token,
          }),
        );
        for (const item of page.Contents ?? []) {
          if (item.Key && item.LastModified) {
            objects.push({ key: item.Key, lastModified: item.LastModified });
          }
        }
        token = page.IsTruncated ? page.NextContinuationToken : undefined;
      } while (token);
    } catch {
      return { status: 'unavailable' };
    }

    return { status: 'listed', objects };
  }

  /** Closes the client's open connections when the app shuts down. */
  onModuleDestroy(): void {
    this.client.destroy();
  }
}
