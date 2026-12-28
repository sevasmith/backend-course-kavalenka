import type { S3Client } from '@aws-sdk/client-s3';
import { Global, Module } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { createHash } from 'node:crypto';
import { createServer, Server } from 'node:http';
import type { IncomingHttpHeaders, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';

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

/**
 * Against a real HTTP server, not a mocked client: what is sent, and when the
 * SDK gives up, is decided below `client.send()`.
 */
describe('S3 upload from a stream', () => {
  interface Received {
    headers: IncomingHttpHeaders;
    body: Buffer;
    /** `false`: the connection was cut before the whole body arrived. */
    complete: boolean;
  }

  let server: Server;
  let client: S3Client;
  let adapter: S3StorageAdapter;
  /** Every request, in the order they ended. */
  let received: Received[];
  /** The status of each answer; 200 when there is none left. */
  let answers: number[];

  beforeEach(async () => {
    received = [];
    answers = [];
    server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (chunk: Buffer) => chunks.push(chunk));
      req.on('error', () => undefined);
      req.on('close', () =>
        received.push({
          headers: req.headers,
          body: Buffer.concat(chunks),
          complete: req.complete,
        }),
      );
      req.on('end', () => res.writeHead(answers.shift() ?? 200).end());
    });
    await new Promise<void>((resolve) => server.listen(0, resolve));
    const { port } = server.address() as AddressInfo;
    client = createS3Client(
      fakeConfig({
        ...s3Config,
        STORAGE_S3_ENDPOINT: `http://127.0.0.1:${port}`,
      }),
    );
    adapter = new S3StorageAdapter(client, 'results');
    // The SDK prints "a non-retryable streaming request" itself.
    jest.spyOn(console, 'warn').mockImplementation();
  });

  afterEach(async () => {
    jest.restoreAllMocks();
    client.destroy();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });

  const data = Buffer.from('0123456789'.repeat(30_000));
  const source = (bytes = data): Readable => {
    const chunks: Buffer[] = [];
    for (let at = 0; at < bytes.length; at += 64 * 1024) {
      chunks.push(bytes.subarray(at, at + 64 * 1024));
    }
    return Readable.from(chunks);
  };

  it.each([
    ['300 KB', data],
    [
      '3 MB, over the limit where the SDK asks first (`Expect`)',
      Buffer.alloc(3e6, 'x'),
    ],
    ['an empty file', Buffer.alloc(0)],
  ])('sends plain bytes with Content-Length: %s', async (_name, bytes) => {
    await expect(
      adapter.write('a', { stream: source(bytes), size: bytes.length }),
    ).resolves.toEqual({ status: 'written' });

    expect(received).toHaveLength(1);
    const { headers, body } = received[0];
    expect(headers['content-length']).toBe(String(bytes.length));
    expect(body.equals(bytes)).toBe(true);
    // The `aws-chunked` format, which not every S3-compatible server knows.
    expect(headers).not.toHaveProperty('transfer-encoding');
    expect(headers).not.toHaveProperty('x-amz-trailer');
    expect(headers['content-encoding'] ?? '').not.toContain('aws-chunked');
  });

  it('still covers a Buffer with a checksum in the signature', async () => {
    await adapter.write('a', data);

    expect(received[0].headers['x-amz-content-sha256']).toBe(
      createHash('sha256').update(data).digest('hex'),
    );
  });

  it('never sends a used stream again, but retries a Buffer', async () => {
    answers = [503];
    const stream = source();
    await expect(
      adapter.write('a', { stream, size: data.length }),
    ).resolves.toEqual({ status: 'unavailable' });
    expect(received).toHaveLength(1);
    expect(stream.destroyed).toBe(true);

    answers = [503];
    await expect(adapter.write('a', data)).resolves.toEqual({
      status: 'written',
    });
    expect(received).toHaveLength(3);
    expect(received.every(({ body }) => body.equals(data))).toBe(true);
  });

  it.each([
    ['is cut off', () => source(data.subarray(0, 200_000))],
    ['is too long', () => source(Buffer.concat([data, data]))],
    [
      'breaks in the middle',
      () => {
        const stream = source();
        let chunks = 0;
        stream.on('data', () => {
          chunks += 1;
          if (chunks === 3) {
            stream.destroy(new Error('EIO'));
          }
        });
        return stream;
      },
    ],
  ])(
    'aborts at once when the stream %s: the server never has a whole object',
    async (_name, open) => {
      const stream = open();
      const startedAt = Date.now();

      await expect(
        adapter.write('a', { stream, size: data.length }),
      ).resolves.toEqual({ status: 'unavailable' });

      // Not after the request timeout of 5 s.
      expect(Date.now() - startedAt).toBeLessThan(2000);
      expect(stream.destroyed).toBe(true);
      // The connection may be cut before the server sees the request at all.
      server.closeAllConnections();
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(received.filter(({ complete }) => complete)).toEqual([]);
    },
  );

  it('does not believe a server that answers before the file was read', async () => {
    server.removeAllListeners('request');
    server.on('request', (_req, res: ServerResponse) => res.end());
    // Bigger than what fits in the buffers on the way.
    const size = 1024 * 1024 * 1024;
    const chunk = Buffer.alloc(64 * 1024);
    const stream = new Readable({
      read() {
        setTimeout(() => this.push(chunk), 1);
      },
    });

    await expect(adapter.write('a', { stream, size })).resolves.toEqual({
      status: 'unavailable',
    });
    expect(stream.destroyed).toBe(true);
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
