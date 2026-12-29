import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { ConfigService } from '../src/core/config/config.service';
import { createTestApp, FakeMailService } from './create-test-app';
import {
  createTestDatabase,
  dropTestDatabase,
  startTestDatabase,
  stopTestDatabase,
} from './test-database';

const DB_NAME = 'app_e2e_registration_outage';

/** The standard error body; the message says nothing about the database. */
const UNAVAILABLE = {
  statusCode: 503,
  code: 'service_unavailable',
  message: 'Service is temporarily unavailable',
};
const INTERNAL_ERROR = {
  statusCode: 500,
  code: 'internal_error',
  message: 'Internal server error',
};

/**
 * The three registration routes when the database fails: 503 for an outage,
 * 500 for a bug. A database of its own, because the tests cut every
 * connection to it.
 */
describe('Registration when the database fails (e2e)', () => {
  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    ({ app, mail } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'true',
      REGISTRATION_EMAIL_CONFIRMATION_METHOD: 'otp',
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_REGISTRATION_LIMIT: '1000',
    }));
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  const post = (path: string, body: object) =>
    request(app.getHttpServer()).post(path).send(body);
  const register = (email: string) =>
    post('/auth/register', { email, password: 'secret12' });
  const confirm = (attemptId: string, code: string) =>
    post('/auth/register/confirm', { attemptId, code });
  const resend = (email: string) => post('/auth/register/resend', { email });

  const registerPending = async (email: string): Promise<string> => {
    const res = await register(email).expect(202);
    return (res.body as { attemptId: string }).attemptId;
  };

  const allowResend = (attemptId: string) =>
    db.query(
      `UPDATE registration_challenges
       SET last_sent_at = now() - interval '61 seconds' WHERE id = $1`,
      [attemptId],
    );

  const userCount = async (email: string): Promise<number> => {
    const [{ count }] = await db.query<{ count: number }[]>(
      'SELECT count(*)::int AS count FROM users WHERE email = $1',
      [email],
    );
    return count;
  };

  it('answers 503 on every route during an outage and works after it', async () => {
    const attemptId = await registerPending('outage@e2e.test');
    const code = mail.lastSecret('outage@e2e.test');
    const resendId = await registerPending('outage-resend@e2e.test');
    await allowResend(resendId);

    await stopTestDatabase(DB_NAME);
    try {
      // Several rounds: the first queries still meet the connections that were
      // cut, the later ones are refused a new connection. Different errors.
      for (let round = 0; round < 3; round += 1) {
        const responses = [
          await register('during-outage@e2e.test'),
          await confirm(attemptId, code),
          await resend('outage-resend@e2e.test'),
        ];
        for (const res of responses) {
          expect(res.body).toEqual(UNAVAILABLE);
          expect(res.status).toBe(503);
        }
      }
      // Without the email step it is another transaction.
      const config = app.get(ConfigService);
      const realGet = config.get.bind(config);
      jest
        .spyOn(config, 'get')
        .mockImplementation((key) =>
          key === 'REGISTRATION_EMAIL_CONFIRMATION_ENABLED'
            ? false
            : realGet(key),
        );
      const active = await register('during-outage@e2e.test');
      expect(active.body).toEqual(UNAVAILABLE);
      expect(active.status).toBe(503);
      jest.restoreAllMocks();
    } finally {
      await startTestDatabase(DB_NAME);
    }

    expect(await userCount('during-outage@e2e.test')).toBe(0);
    await register('during-outage@e2e.test').expect(202);
    await confirm(attemptId, code).expect(200);
    await resend('outage-resend@e2e.test').expect(202);
  });

  it('answers 503 when the connection is cut in the middle of a confirmation', async () => {
    const attemptId = await registerPending('cut@e2e.test');
    const code = mail.lastSecret('cut@e2e.test');

    // The confirmation waits for the policy lock; then its connection is cut.
    const holder = db.createQueryRunner();
    await holder.startTransaction();
    try {
      await holder.query('SELECT * FROM rbac_policy_state FOR UPDATE');
      const response = confirm(attemptId, code).then((res) => res);

      let cut = 0;
      while (cut === 0) {
        const rows = await db.query<unknown[]>(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
           WHERE datname = $1 AND cardinality(pg_blocking_pids(pid)) > 0`,
          [DB_NAME],
        );
        cut = rows.length;
      }

      const res = await response;
      expect(res.body).toEqual(UNAVAILABLE);
      expect(res.status).toBe(503);
    } finally {
      await holder.rollbackTransaction();
      await holder.release();
    }

    // Rolled back: the same code still works.
    await confirm(attemptId, code).expect(200);
  });

  it('still answers 500 for a bug and 409 for a taken email', async () => {
    const attemptId = await registerPending('bug@e2e.test');
    const code = mail.lastSecret('bug@e2e.test');
    await allowResend(attemptId);

    await register('bug@e2e.test').expect(409);

    // A query for a table that does not exist: the server is up, the SQL is
    // wrong.
    await db.query('ALTER TABLE registration_challenges RENAME TO hidden');
    try {
      for (const res of [
        await register('bug-new@e2e.test'),
        await confirm(attemptId, code),
        await resend('bug@e2e.test'),
      ]) {
        expect(res.body).toEqual(INTERNAL_ERROR);
        expect(res.status).toBe(500);
      }
    } finally {
      await db.query('ALTER TABLE hidden RENAME TO registration_challenges');
    }
  });
});
