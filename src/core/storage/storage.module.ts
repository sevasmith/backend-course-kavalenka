import { S3Client } from '@aws-sdk/client-s3';
import { Module } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { S3_TIMEOUT_MS, STORAGE_ADAPTER } from './storage.types';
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

  const endpoint = config.get('STORAGE_S3_ENDPOINT');
  const client = new S3Client({
    region: requireSetting(config, 'STORAGE_S3_REGION'),
    endpoint,
    // MinIO and most self-hosted services serve `host/bucket/key`, not
    // AWS's `bucket.host/key`. AWS S3 itself (no endpoint) keeps its default.
    forcePathStyle: Boolean(endpoint),
    credentials: {
      accessKeyId: requireSetting(config, 'STORAGE_S3_ACCESS_KEY_ID'),
      secretAccessKey: requireSetting(config, 'STORAGE_S3_SECRET_ACCESS_KEY'),
    },
    requestHandler: {
      connectionTimeout: S3_TIMEOUT_MS,
      requestTimeout: S3_TIMEOUT_MS,
    },
  });

  return new S3StorageAdapter(
    client,
    requireSetting(config, 'STORAGE_S3_BUCKET'),
  );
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
