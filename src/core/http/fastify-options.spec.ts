import Fastify, { FastifyInstance } from 'fastify';

import { generateRequestId } from '@/core/logging/request-context';
import { createFastifyOptions, MAX_PATH_PARAM_LENGTH } from './fastify-options';

/**
 * Goes through the real Fastify router: the 100-character default limit
 * turns a long parameter into a 404 before any Nest guard runs, which a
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

  it('keeps the app request ids', () => {
    expect(createFastifyOptions().genReqId).toBe(generateRequestId);
  });

  it('is needed: without it, a 101-character parameter is not routed', async () => {
    const plain = Fastify();
    plain.get('/users/:userId', (request) => request.params);

    const response = await plain.inject(`/users/${'a'.repeat(101)}`);
    await plain.close();

    expect(response.statusCode).toBe(404);
  });
});
