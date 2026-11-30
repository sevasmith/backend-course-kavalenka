import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import { createStorageAdapter, StorageModule } from './storage.module';
import { STORAGE_ADAPTER } from './storage.types';

const fakeConfig = (values: Partial<Config>): ConfigService =>
  ({
    get: (key: keyof Config) => values[key],
  }) as ConfigService;

const localConfig: Partial<Config> = {
  STORAGE_DRIVER: 'local',
  STORAGE_LOCAL_DIR: './storage',
};

const s3Config: Partial<Config> = {
  STORAGE_DRIVER: 's3',
  STORAGE_S3_REGION: 'us-east-1',
  STORAGE_S3_BUCKET: 'avatars',
  STORAGE_S3_ACCESS_KEY_ID: 'access-key',
  STORAGE_S3_SECRET_ACCESS_KEY: 'secret-key',
};

describe('createStorageAdapter', () => {
  it('builds the local adapter for local', () => {
    expect(createStorageAdapter(fakeConfig(localConfig))).toBeInstanceOf(
      LocalStorageAdapter,
    );
  });

  it('builds the S3 adapter for s3', () => {
    expect(createStorageAdapter(fakeConfig(s3Config))).toBeInstanceOf(
      S3StorageAdapter,
    );
  });

  it('uses path-style addresses only with a custom endpoint', () => {
    const forcePathStyle = (config: Partial<Config>) => {
      const adapter = createStorageAdapter(fakeConfig(config));
      // `client` is private; read it only to check the S3 settings.
      const client = (adapter as unknown as { client: S3ClientLike }).client;
      return client.config.forcePathStyle;
    };

    expect(forcePathStyle(s3Config)).toBe(false);
    expect(
      forcePathStyle({
        ...s3Config,
        STORAGE_S3_ENDPOINT: 'http://localhost:9000',
      }),
    ).toBe(true);
  });

  it('fails without a required setting, naming only the variable', () => {
    expect(() =>
      createStorageAdapter(
        fakeConfig({ ...s3Config, STORAGE_S3_SECRET_ACCESS_KEY: undefined }),
      ),
    ).toThrow('STORAGE_S3_SECRET_ACCESS_KEY is required');
  });
});

type S3ClientLike = { config: { forcePathStyle?: boolean } };

describe('StorageModule', () => {
  const compile = async (values: Partial<Config>) => {
    @Global()
    @Module({
      providers: [{ provide: ConfigService, useValue: fakeConfig(values) }],
      exports: [ConfigService],
    })
    class FakeConfigModule {}

    const moduleRef = await Test.createTestingModule({
      imports: [FakeConfigModule, StorageModule],
    }).compile();
    return moduleRef;
  };

  it.each([
    ['local', localConfig, LocalStorageAdapter],
    ['s3', s3Config, S3StorageAdapter],
  ])('injects the %s adapter', async (_driver, values, expected) => {
    const moduleRef = await compile(values);

    expect(moduleRef.get(STORAGE_ADAPTER)).toBeInstanceOf(expected);

    await moduleRef.close();
  });
});
