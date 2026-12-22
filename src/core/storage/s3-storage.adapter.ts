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

import { s3WriteTimeoutMs } from './storage.types';
import type {
  StorageAdapter,
  StorageDeleteResult,
  StorageListResult,
  StorageObjectInfo,
  StorageReadResult,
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
   * One `PutObject` with the whole buffer. S3 stores an object only when all
   * of its bytes arrived, so a failed upload never leaves a partial object.
   * `ContentLength` is sent so the SDK doesn't need to measure the body.
   * The timeout grows with the size: the client's own one would cut off a
   * large upload that is still making progress.
   */
  async write(key: string, data: Buffer): Promise<StorageWriteResult> {
    if (!key) {
      return { status: 'unavailable' };
    }

    try {
      await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: data,
          ContentLength: data.length,
        }),
        { requestTimeout: s3WriteTimeoutMs(data.length) },
      );
      return { status: 'written' };
    } catch {
      return { status: 'unavailable' };
    }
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
