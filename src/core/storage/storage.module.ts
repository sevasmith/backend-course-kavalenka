import { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import {
  S3_MAX_ATTEMPTS,
  S3_TIMEOUT_MS,
  STORAGE_ADAPTER,
} from './storage.types';
import type { StorageAdapter } from './storage.types';

/**
 * Builds the adapter `STORAGE_DRIVER` names. Config validation already
 * guarantees the settings each driver needs, so a missing one here is a
 * bug, not a user error.
 */
export function createStorageAdapter(config: ConfigService): StorageAdapter {
  if (config.get('STORAGE_DRIVER') === 'local') {
    return new LocalStorageAdapter(requireSetting(config, 'STORAGE_LOCAL_DIR'));
  }

  return new S3StorageAdapter(
    createS3Client(config),
    requireSetting(config, 'STORAGE_S3_BUCKET'),
  );
}

/**
 * The S3 client for the `s3` driver. `timeoutMs` is a parameter only so a
 * test can prove the timeout works without waiting seconds.
 */
export function createS3Client(
  config: ConfigService,
  timeoutMs = S3_TIMEOUT_MS,
): S3Client {
  const endpoint = config.get('STORAGE_S3_ENDPOINT');
  return new S3Client({
    region: requireSetting(config, 'STORAGE_S3_REGION'),
    endpoint,
    // MinIO and most self-hosted services serve `host/bucket/key`, not
    // AWS's `bucket.host/key`. AWS S3 itself (no endpoint) keeps its default.
    forcePathStyle: Boolean(endpoint),
    credentials: {
      accessKeyId: requireSetting(config, 'STORAGE_S3_ACCESS_KEY_ID'),
      secretAccessKey: requireSetting(config, 'STORAGE_S3_SECRET_ACCESS_KEY'),
    },
    maxAttempts: S3_MAX_ATTEMPTS,
    // By default the SDK adds a CRC32 to every upload. For a stream it can
    // only come after the body, so the SDK drops `Content-Length` and sends
    // the `aws-chunked` format, which many S3-compatible servers don't
    // support. Without the extra checksum a stream is sent as plain bytes
    // with `Content-Length`; a `Buffer` is still covered by the SHA-256 in
    // the request signature.
    requestChecksumCalculation: 'WHEN_REQUIRED',
    requestHandler: {
      connectionTimeout: timeoutMs,
      requestTimeout: timeoutMs,
      // Without this, an expired `requestTimeout` only logs a warning and
      // the request keeps waiting forever.
      throwOnRequestTimeout: true,
    },
  });
}

type StorageSetting =
  | 'STORAGE_LOCAL_DIR'
  | 'STORAGE_S3_REGION'
  | 'STORAGE_S3_BUCKET'
  | 'STORAGE_S3_ACCESS_KEY_ID'
  | 'STORAGE_S3_SECRET_ACCESS_KEY';

function requireSetting(config: ConfigService, key: StorageSetting): string {
  const value = config.get(key);
  if (!value) {
    // Names the variable only: the value may be a secret.
    throw new Error(`${key} is required for this STORAGE_DRIVER`);
  }
  return value;
}

/**
 * Provides the active `StorageAdapter` under `STORAGE_ADAPTER`. Import this
 * module where files are read or deleted (the photo route, 1.4).
 */
@Module({
  providers: [
    {
      provide: STORAGE_ADAPTER,
      inject: [ConfigService],
      useFactory: createStorageAdapter,
    },
  ],
  exports: [STORAGE_ADAPTER],
})
export class StorageModule {}
