import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * `GET /users/{userId}/deletion-status` (1.6 §1.3.4): the Self branch with
 * a `Deletion-Receipt` and no session, the Admin branch with a session,
 * and the per-IP limit shared by both. The jobs are created through the
 * admin `DELETE`, so they stay `queued` (the worker intervals are stopped).
 */
const DB_NAME = 'app_e2e_users_deletion_status';
const DOMAIN = 'users-deletion-status.e2e.test';
/** Low, so the last test can reach it; the tests before it stay under. */
const STATUS_LIMIT = 25;

describe('Users deletion status (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  let adminId: string;
  /** `user` role: `users@delete`, no `delete_any`. */
  let aliceId: string;
  /** `deleting`, with the jobs `carolJob` and `daveJob`. */
  let carolId: string;
  let daveId: string;
  let carolJob: string;
  let daveJob: string;
  /** Active, no job. */
  let erinId: string;

  let emailCounter = 0;
  const insertUser = async (): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', 'active') RETURNING id`,
      [`user-${emailCounter}@${DOMAIN}`],
    );
    return rows[0].id;
  };

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;
  const newKey = () => randomBytes(16).toString('hex');

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    aliceId = await insertUser();
    carolId = await insertUser();
    daveId = await insertUser();
    erinId = await insertUser();

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
      THROTTLE_DELETION_STATUS_LIMIT: String(STATUS_LIMIT),
    }));
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }

    carolJob = newKey();
    daveJob = newKey();
    for (const [userId, key] of [
      [carolId, carolJob],
      [daveId, daveJob],
    ]) {
      await http()
        .delete(`/users/${userId}`)
        .set('Cookie', cookieOf(adminId))
        .set('Idempotency-Key', key)
        .expect(202);
    }
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  /** `receipt` set → Self branch; `cookieUser` set → a session cookie. */
  const status = (
    userId: string,
    { receipt, cookieUser }: { receipt?: string; cookieUser?: string } = {},
  ) => {
    const req = http().get(`/users/${userId}/deletion-status`);
    if (receipt !== undefined) req.set('Deletion-Receipt', receipt);
    if (cookieUser !== undefined) req.set('Cookie', cookieOf(cookieUser));
    return req;
  };

  const expectError = (
    res: request.Response,
    httpStatus: number,
    code: string,
  ) => {
    expect(res.status).toBe(httpStatus);
    expect(res.body).toMatchObject({ statusCode: httpStatus, code });
  };

  const expectJob = (res: request.Response, jobId: string) => {
    expect(res.status).toBe(200);
    // Only these fields: no user id, tombstone, attempts or error code.
    expect(res.body).toEqual({
      jobId,
      status: 'queued',
      createdAt: expect.any(String) as string,
      updatedAt: expect.any(String) as string,
      finishedAt: null,
    });
  };

  describe('Self branch (Deletion-Receipt, no session)', () => {
    it('returns the own job without a cookie, and ignores a dead cookie', async () => {
      expectJob(await status(carolId, { receipt: carolJob }), carolJob);
      // Carol is `deleting`: her old cookie would be a 401 elsewhere, but
      // with the receipt it is not read at all.
      expectJob(
        await status(carolId, { receipt: carolJob, cookieUser: carolId }),
        carolJob,
      );
    });

    it("404 for another user's receipt, an unknown or a malformed one", async () => {
      expectError(
        await status(carolId, { receipt: daveJob }),
        404,
        'not_found',
      );
      expectError(
        await status(carolId, { receipt: newKey() }),
        404,
        'not_found',
      );
      expectError(
        await status(carolId, { receipt: 'NOT-A-KEY' }),
        404,
        'not_found',
      );
      // A user without a job, with someone else's receipt.
      expectError(
        await status(erinId, { receipt: carolJob }),
        404,
        'not_found',
      );
    });
  });

  describe('Admin branch (session, no header)', () => {
    it("returns someone else's job to an admin", async () => {
      expectJob(await status(daveId, { cookieUser: adminId }), daveJob);
    });

    it('own id: 403 permission_denied (use the receipt)', async () => {
      expectError(
        await status(adminId, { cookieUser: adminId }),
        403,
        'permission_denied',
      );
    });

    it('a user without a job or a missing user: 404', async () => {
      expectError(
        await status(erinId, { cookieUser: adminId }),
        404,
        'not_found',
      );
      expectError(
        await status(randomUUID(), { cookieUser: adminId }),
        404,
        'not_found',
      );
    });

    it('without users@delete_any: 403 ownership_denied; no session: 401', async () => {
      expectError(
        await status(daveId, { cookieUser: aliceId }),
        403,
        'ownership_denied',
      );
      expectError(await status(daveId), 401, 'invalid_session');
      // A `deleting` user's own session doesn't open the Admin branch.
      expectError(
        await status(carolId, { cookieUser: carolId }),
        401,
        'invalid_session',
      );
    });
  });

  it('limits both branches per IP: 429 rate_limit_exceeded before the lookup', async () => {
    // The per-IP counter is shared with every earlier test in this file
    // (same app, same IP), so some of the STATUS_LIMIT requests are already
    // used. The loop does not count on a fixed number: it stops at the first
    // 429, and STATUS_LIMIT + 1 requests are enough even on a fresh counter.
    // Keep this test last: any status request after it gets 429.
    let limited: request.Response | undefined;
    for (let i = 0; i <= STATUS_LIMIT && !limited; i += 1) {
      const res = await status(carolId, { receipt: carolJob });
      if (res.status === 429) limited = res;
      else expect(res.status).toBe(200);
    }
    expect(limited).toBeDefined();
    expectError(limited!, 429, 'rate_limit_exceeded');

    // The same counter for the Admin branch and an unknown receipt.
    expectError(
      await status(daveId, { cookieUser: adminId }),
      429,
      'rate_limit_exceeded',
    );
    expectError(
      await status(carolId, { receipt: newKey() }),
      429,
      'rate_limit_exceeded',
    );
  });
});
