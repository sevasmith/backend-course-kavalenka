import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import Fastify, { FastifyInstance } from 'fastify';

import { generateRequestId } from '@/core/logging/request-context';
import { createFastifyOptions, MAX_PATH_PARAM_LENGTH } from './fastify-options';

/**
 * Goes through the real Fastify router: the 100-character default limit
 * turns a long parameter into a 414 before any Nest guard runs, which a
 * unit test of the guard can't see.
 */
describe('createFastifyOptions', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify(createFastifyOptions());
    app.get('/users/:userId', (request) => request.params);
    await app.ready();
  });

  afterAll(() => app.close());

  const get = (userId: string) => app.inject(`/users/${userId}`);

  it.each([
    ['128 characters, the longest valid userId', 128],
    ['129 characters, so the guard can answer 400', 129],
    ['the configured limit', MAX_PATH_PARAM_LENGTH],
  ])('routes a parameter of %s', async (_name, length) => {
    const userId = 'a'.repeat(length);

    const response = await get(userId);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ userId });
  });

  it('answers a longer parameter with our 404, without repeating it', async () => {
    const response = await get('a'.repeat(MAX_PATH_PARAM_LENGTH + 1));

    expect(response.statusCode).toBe(404);
    expect(response.json()).toEqual({
      statusCode: 404,
      code: 'not_found',
      message: 'Not found',
    });
  });

  it('keeps the app request ids', () => {
    expect(createFastifyOptions().genReqId).toBe(generateRequestId);
  });

  it('is needed: without it, a 101-character parameter is not routed', async () => {
    const plain = Fastify();
    plain.get('/users/:userId', (request) => request.params);

    const response = await plain.inject(`/users/${'a'.repeat(101)}`);
    await plain.close();

    expect(response.statusCode).toBe(414);
  });
});

/** Who `request.ip` is, asked from the real Fastify. */
describe('createFastifyOptions: TRUST_PROXY', () => {
  const proxy = '10.0.0.5';
  const stranger = '203.0.113.7';
  const client = '198.51.100.1';
  const fake = '1.2.3.4';

  let savedTrustProxy: string | undefined;

  beforeEach(() => {
    savedTrustProxy = process.env.TRUST_PROXY;
    delete process.env.TRUST_PROXY;
  });

  afterEach(() => {
    delete process.env.TRUST_PROXY;
    if (savedTrustProxy !== undefined) {
      process.env.TRUST_PROXY = savedTrustProxy;
    }
  });

  /** `request.ip` for a connection from `from` with this `X-Forwarded-For`. */
  const ipOf = async (
    from: string,
    forwardedFor: string,
    createOptions = createFastifyOptions,
  ) => {
    const app = Fastify(createOptions());
    app.get('/ip', (request) => request.ip);
    const response = await app.inject({
      url: '/ip',
      remoteAddress: from,
      headers: { 'x-forwarded-for': forwardedFor },
    });
    await app.close();
    return response.body;
  };

  it('ignores X-Forwarded-For by default', async () => {
    expect(await ipOf(stranger, fake)).toBe(stranger);
  });

  it.each([proxy, '10.0.0.0/8', `::1, ${proxy}`])(
    'believes only the listed proxy (%s)',
    async (value) => {
      process.env.TRUST_PROXY = value;

      expect(await ipOf(proxy, client)).toBe(client);
      expect(await ipOf(stranger, fake)).toBe(stranger);
    },
  );

  it('knows a listed IPv4 proxy on an IPv6 socket', async () => {
    process.env.TRUST_PROXY = proxy;

    expect(await ipOf(`::ffff:${proxy}`, client)).toBe(client);
  });

  // A proxy appends the address it saw, so what the client wrote is on the left.
  it('takes the address the proxy added, not the one the client sent', async () => {
    process.env.TRUST_PROXY = proxy;

    expect(await ipOf(proxy, `${fake}, ${client}`)).toBe(client);
  });

  it('skips every listed proxy in a row', async () => {
    process.env.TRUST_PROXY = `${proxy}, 10.0.0.9`;

    expect(await ipOf(proxy, `${fake}, ${client}, 10.0.0.9`)).toBe(client);
  });

  it.each(['true', '1'])(
    'throws on a value without addresses (%s)',
    (value) => {
      process.env.TRUST_PROXY = value;

      expect(() => createFastifyOptions()).toThrow('TRUST_PROXY must be');
    },
  );

  it('applies a value set only in .env', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'trust-proxy-'));
    const cwd = process.cwd();
    try {
      writeFileSync(path.join(dir, '.env'), `TRUST_PROXY=${proxy}\n`);
      process.chdir(dir);

      // A fresh copy of the module, as when `main.ts` starts in that folder.
      let fresh: typeof import('./fastify-options') | undefined;
      jest.isolateModules(() => {
        fresh =
          jest.requireActual<typeof import('./fastify-options')>(
            './fastify-options',
          );
      });

      expect(await ipOf(proxy, client, fresh?.createFastifyOptions)).toBe(
        client,
      );
    } finally {
      process.chdir(cwd);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
