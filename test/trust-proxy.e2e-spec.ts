import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';

import { createTestApp } from './create-test-app';

/**
 * Behind a trusted proxy the per-IP limits count real clients. The test
 * itself plays the proxy: it connects from the loopback address. The case
 * without a trusted proxy is in `login-throttle.e2e-spec.ts`.
 */
describe('TRUST_PROXY (e2e)', () => {
  let app: NestFastifyApplication;

  beforeAll(async () => {
    ({ app } = await createTestApp({
      TRUST_PROXY: '127.0.0.1, ::1',
      THROTTLE_LOGIN_LIMIT: '2',
      THROTTLE_LOGIN_TTL: '60000',
    }));
  });

  afterAll(async () => {
    await app.close();
  });

  const loginFrom = (forwardedFor: string) =>
    request(app.getHttpServer())
      .post('/auth/login')
      .set('X-Forwarded-For', forwardedFor)
      .send({});

  it('gives each client its own limit', async () => {
    await loginFrom('198.51.100.1').expect(400);
    await loginFrom('198.51.100.1').expect(400);
    await loginFrom('198.51.100.1').expect(429);

    await loginFrom('198.51.100.2').expect(400);
  });

  // The proxy appends the address it saw; the client controls only the left.
  it('is not avoided by a fake address in front of the real one', async () => {
    await loginFrom('1.1.1.1, 198.51.100.3').expect(400);
    await loginFrom('1.1.1.2, 198.51.100.3').expect(400);
    await loginFrom('1.1.1.3, 198.51.100.3').expect(429);
  });
});
