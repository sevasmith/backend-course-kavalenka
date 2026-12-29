import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import { randomBytes, randomUUID } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Admin deletion (1.6 §1.3.3) in the real app: `DELETE /users/{userId}`
 * with the real guard chain and the shared acceptance step. The worker
 * intervals are stopped, so the jobs stay `queued` and the rows can be
 * checked as accepted. The 409 for the last active `rbac@manage` holder
 * deletes the bootstrap admin, so it has its own app (config is read once
 * per file) in users-deletion-last-manager.e2e-spec.ts.
 */
const DB_NAME = 'app_e2e_users_deletion_admin';
const DOMAIN = 'users-deletion-admin.e2e.test';

describe('Users deletion by an admin (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  /** The bootstrap admin: `rbac@manage` and every `users` action. */
  let adminId: string;
  /** Active before the bootstrap: the `user` role (no `delete_any`). */
  const targets: string[] = [];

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

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    for (let i = 0; i < 10; i += 1) {
      targets.push(await insertUser());
    }

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
    }));

    // No background worker run between the request and the checks.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;
  const newKey = () => randomBytes(16).toString('hex');

  const nextTarget = (): string => {
    const id = targets.shift();
    if (!id) throw new Error('Add more users in beforeAll');
    return id;
  };

  const deleteUser = (
    actorId: string | null,
    userId: string,
    key: string | undefined,
  ) => {
    const req = http().delete(`/users/${userId}`);
    if (actorId !== null) req.set('Cookie', cookieOf(actorId));
    if (key !== undefined) req.set('Idempotency-Key', key);
    return req;
  };

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const statusOf = async (userId: string): Promise<string> => {
    const rows: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0].status;
  };

  const jobsOf = (
    userId: string,
  ): Promise<{ id: string; status: string; attempts: number }[]> =>
    db.query(
      `SELECT id, status, attempts FROM deletion_jobs WHERE user_id = $1`,
      [userId],
    );

  const policyVersion = async (): Promise<number> => {
    const rows: { version: number }[] = await db.query(
      `SELECT version FROM rbac_policy_state WHERE id = 1`,
    );
    return Number(rows[0].version);
  };

  it('accepts with 202, blocks the user and starts a queued job', async () => {
    const target = nextTarget();
    const key = newKey();
    const versionBefore = await policyVersion();

    const res = await deleteUser(adminId, target, key).expect(202);

    expect(res.body).toEqual({
      jobId: key,
      status: 'queued',
      statusUrl: `/users/${target}/deletion-status`,
    });
    // The admin's own session goes on: no expired cookies.
    expect(res.headers['set-cookie']).toBeUndefined();

    expect(await statusOf(target)).toBe('deleting');
    expect(await jobsOf(target)).toEqual([
      { id: key, status: 'queued', attempts: 0 },
    ]);
    const roles: unknown[] = await db.query(
      `SELECT 1 FROM user_roles WHERE user_id = $1`,
      [target],
    );
    expect(roles).toHaveLength(0);
    expect(await policyVersion()).toBe(versionBefore + 1);

    // The target's old session is dead at once.
    expectError(
      await http().get(`/users/${target}`).set('Cookie', cookieOf(target)),
      401,
      'invalid_session',
    );
  });

  it('a lost 202: the retry with the same key gets the same job, a new key the existing one', async () => {
    const target = nextTarget();
    const key = newKey();

    const first = await deleteUser(adminId, target, key).expect(202);
    const retry = await deleteUser(adminId, target, key).expect(202);
    expect(retry.body).toEqual(first.body);

    // Another key for the same user: still the one job, not a second one.
    const other = await deleteUser(adminId, target, newKey()).expect(202);
    expect(other.body).toEqual(first.body);
    expect(await jobsOf(target)).toHaveLength(1);
  });

  it('without a key: the server generates the jobId, and a repeat returns it', async () => {
    const target = nextTarget();

    const first = await deleteUser(adminId, target, undefined).expect(202);
    const { jobId } = first.body as { jobId: string };
    expect(jobId).toMatch(/^[0-9a-f]{32}$/);
    expect(first.body).toEqual({
      jobId,
      status: 'queued',
      statusUrl: `/users/${target}/deletion-status`,
    });

    // Without a key again, and with a new one: still the one job.
    for (const key of [undefined, newKey()]) {
      const repeat = await deleteUser(adminId, target, key).expect(202);
      expect(repeat.body).toEqual(first.body);
    }
    expect(await jobsOf(target)).toEqual([
      { id: jobId, status: 'queued', attempts: 0 },
    ]);
  });

  it('parallel requests, with and without a key: one job, the same answer', async () => {
    const target = nextTarget();

    const answers = await Promise.all(
      [undefined, undefined, undefined, newKey(), newKey()].map((key) =>
        deleteUser(adminId, target, key),
      ),
    );

    const jobs = await jobsOf(target);
    expect(jobs).toHaveLength(1);
    for (const res of answers) {
      expect(res.status).toBe(202);
      expect(res.body).toMatchObject({ jobId: jobs[0].id });
    }
  });

  it('a bad key is 400 before 401, 403 and 404; a missing key changes no other check', async () => {
    const target = nextTarget();
    const badKeys = ['', 'not-a-key', newKey().toUpperCase()];
    for (const key of badKeys) {
      expectError(await deleteUser(adminId, target, key), 400, 'bad_request');
      expectError(await deleteUser(null, target, key), 400, 'bad_request');
      expectError(await deleteUser(adminId, adminId, key), 400, 'bad_request');
      expectError(
        await deleteUser(adminId, randomUUID(), key),
        400,
        'bad_request',
      );
    }
    // The header sent on two lines, even with the same valid key.
    const key = newKey();
    expectError(
      await deleteUser(adminId, target, undefined).set({
        'Idempotency-Key': [key, key],
      }),
      400,
      'bad_request',
    );
    expect(await statusOf(target)).toBe('active');

    expectError(
      await deleteUser(null, target, undefined),
      401,
      'invalid_session',
    );
    expectError(
      await deleteUser(adminId, adminId, undefined),
      403,
      'self_confirmation_required',
    );
    expectError(
      await deleteUser(target, adminId, undefined),
      403,
      'ownership_denied',
    );
    expectError(
      await deleteUser(adminId, randomUUID(), undefined),
      404,
      'not_found',
    );
    expect(await statusOf(target)).toBe('active');
  });

  it('the same key for another target: 409, nothing changes', async () => {
    const first = nextTarget();
    const second = nextTarget();
    const key = newKey();
    await deleteUser(adminId, first, key).expect(202);

    expectError(await deleteUser(adminId, second, key), 409, 'conflict');
    expect(await statusOf(second)).toBe('active');
    expect(await jobsOf(second)).toHaveLength(0);
  });

  it('own id: 403 self_confirmation_required, for an admin and a plain user', async () => {
    expectError(
      await deleteUser(adminId, adminId, newKey()),
      403,
      'self_confirmation_required',
    );
    expect(await statusOf(adminId)).toBe('active');

    const user = nextTarget();
    expectError(
      await deleteUser(user, user, newKey()),
      403,
      'self_confirmation_required',
    );
    expect(await statusOf(user)).toBe('active');
  });

  it("someone else's id without users@delete_any: 403 ownership_denied", async () => {
    const actor = nextTarget();
    const target = nextTarget();

    expectError(
      await deleteUser(actor, target, newKey()),
      403,
      'ownership_denied',
    );
    expect(await statusOf(target)).toBe('active');
  });

  it('a missing target: 404; a bad key: 400; no session: 401', async () => {
    expectError(
      await deleteUser(adminId, randomUUID(), newKey()),
      404,
      'not_found',
    );
    expectError(
      await deleteUser(adminId, randomUUID(), 'not-a-key'),
      400,
      'bad_request',
    );
    expectError(
      await deleteUser(null, randomUUID(), newKey()),
      401,
      'invalid_session',
    );
  });
});
