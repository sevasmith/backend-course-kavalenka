import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { OnModuleDestroy } from '@nestjs/common';
import { Readable } from 'node:stream';

import type {
  StorageAdapter,
  StorageDeleteResult,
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
      const { Body } = await this.client.send(
        new GetObjectCommand({ Bucket: this.bucket, Key: key }),
      );
      // In Node.js the body is a `Readable` (an HTTP response stream).
      // Anything else means the SDK answered in a way we can't stream.
      if (!(Body instanceof Readable)) {
        return { status: 'unavailable' };
      }
      return { status: 'found', stream: Body };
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

  /** Closes the client's open connections when the app shuts down. */
  onModuleDestroy(): void {
    this.client.destroy();
  }
}
