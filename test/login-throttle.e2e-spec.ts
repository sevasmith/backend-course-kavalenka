import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';

import { createTestApp } from './create-test-app';

/**
 * The IP limits with their default numbers: 30 login requests per minute
 * (`task.md`) and, on other routes, the global 10 per window. The bodies are
 * invalid on purpose: the guard runs before validation, so they count and no
 * password is checked.
 */
describe('Login IP rate limit (e2e)', () => {
  const globalLimit = 10;
  const loginLimit = 30;

  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({
      THROTTLE_GLOBAL_LIMIT: String(globalLimit),
      // Longer than the default 10 s, so a slow run can't start a new window.
      THROTTLE_GLOBAL_TTL: '60000',
      THROTTLE_REGISTRATION_LIMIT: '1000',
      THROTTLE_LOGIN_LIMIT: String(loginLimit),
      THROTTLE_LOGIN_TTL: '60000',
      TRUST_PROXY: '',
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (path: string) =>
    request(app.getHttpServer()).post(path).send({});

  // The 11th request passes too: the global limit doesn't apply to login.
  it('returns 429 on login only after 30 requests', async () => {
    for (let i = 0; i < loginLimit; i++) {
      await post('/auth/login').expect(400);
    }

    const res = await post('/auth/login').expect(429);
    // Our shape and text, not the library's "ThrottlerException: ...".
    expect(res.body).toEqual({
      statusCode: 429,
      code: 'rate_limit_exceeded',
      message: 'Too many requests, try again later',
      retryAfterSeconds: expect.any(Number) as number,
    });
    expect(
      (res.body as { retryAfterSeconds: number }).retryAfterSeconds,
    ).toBeGreaterThanOrEqual(1);
  });

  // The limit is used up by the test above. With no trusted proxy, a new
  // `X-Forwarded-For` must not give a new counter.
  it('is not avoided with a fake X-Forwarded-For', async () => {
    await post('/auth/login').set('X-Forwarded-For', '1.2.3.4').expect(429);
  });

  // Same limit, own counter per route. No cookie: 401, but it still counts.
  it('returns 429 on refresh only after 30 requests', async () => {
    for (let i = 0; i < loginLimit; i++) {
      await post('/auth/refresh').expect(401);
    }

    const res = await post('/auth/refresh').expect(429);
    expect(res.body).toMatchObject({
      statusCode: 429,
      code: 'rate_limit_exceeded',
    });
  });

  it.each(['/auth/register', '/auth/login/confirm'])(
    'keeps the global limit on %s',
    async (path) => {
      for (let i = 0; i < globalLimit; i++) {
        await post(path).expect(400);
      }

      await post(path).expect(429);
    },
  );
});
