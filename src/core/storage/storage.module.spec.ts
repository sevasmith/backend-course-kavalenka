import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { ConfigService } from '@/core/config/config.service';
import type { Config } from '@/core/config/config.types';
import { LocalStorageAdapter } from './local-storage.adapter';
import { S3StorageAdapter } from './s3-storage.adapter';
import {
  createS3Client,
  createStorageAdapter,
  StorageModule,
} from './storage.module';
import { s3WriteTimeoutMs, STORAGE_ADAPTER } from './storage.types';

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

describe('createS3Client', () => {
  // A real server that accepts the connection and never answers. A mocked
  // client can't show this bug: the timeout lives in the HTTP layer.
  let server: Server;
  let endpoint: string;

  beforeAll(async () => {
    server = createServer(() => undefined);
    await new Promise<void>((resolve) => server.listen(0, resolve));
    endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  it('gives up on a silent server instead of waiting forever', async () => {
    const client = createS3Client(
      fakeConfig({ ...s3Config, STORAGE_S3_ENDPOINT: endpoint }),
      200,
    );
    const adapter = new S3StorageAdapter(client, 'avatars');
    const started = Date.now();

    const result = await adapter.read('a.webp');

    // 2 attempts x 200 ms plus a short retry delay.
    expect(result).toEqual({ status: 'unavailable' });
    expect(Date.now() - started).toBeLessThan(2000);
    client.destroy();
  });

  it('lets a slow upload finish: its limit grows with the size', async () => {
    // Answers only after the whole body arrived, 400 ms later than the
    // client's own 200 ms limit allows.
    let received = 0;
    const slowServer = createServer((req, res) => {
      req.on('data', (chunk: Buffer) => (received += chunk.length));
      req.on('end', () => setTimeout(() => res.end(), 600));
    });
    await new Promise<void>((resolve) => slowServer.listen(0, resolve));
    const { port } = slowServer.address() as AddressInfo;
    const client = createS3Client(
      fakeConfig({
        ...s3Config,
        STORAGE_S3_ENDPOINT: `http://127.0.0.1:${port}`,
      }),
      200,
    );

    try {
      const data = Buffer.alloc(1024 * 1024);
      await expect(
        new S3StorageAdapter(client, 'results').write('a', data),
      ).resolves.toEqual({ status: 'written' });
      // One try, not a retry after a timeout.
      expect(received).toBeGreaterThanOrEqual(data.length);
      expect(received).toBeLessThan(2 * data.length);
    } finally {
      client.destroy();
      slowServer.closeAllConnections();
      await new Promise((resolve) => slowServer.close(resolve));
    }
  });
});

describe('s3WriteTimeoutMs', () => {
  it.each([
    ['an empty body', 0, 5000],
    ['a 100 KiB avatar', 100 * 1024, 5098],
    ['a 50 MiB result', 50 * 1024 * 1024, 55_000],
  ])('gives %s its limit', (_name, bytes, expected) => {
    expect(s3WriteTimeoutMs(bytes)).toBe(expected);
  });
});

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
