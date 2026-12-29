import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import { createTestApp, FakeMailService } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Self deletion confirm (1.6 §1.3.2) in the real app, with the real guard
 * chain: the idempotent repeat must answer before the session check, since
 * after acceptance the user is `deleting` and the session no longer works.
 */
const DB_NAME = 'app_e2e_users_deletion_confirm';
const DOMAIN = 'users-deletion-confirm.e2e.test';

describe('Users deletion confirm (e2e)', () => {
  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;

  let adminId: string;
  const selfUsers: string[] = [];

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
    // Created before the bootstrap, so they get the `user` role
    // (`users@delete`).
    for (let i = 0; i < 8; i += 1) {
      selfUsers.push(await insertUser());
    }

    ({ app, mail } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      DELETION_CONFIRMATION_METHOD: 'otp',
      THROTTLE_GLOBAL_LIMIT: '1000',
    }));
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

  const nextSelfUser = (): string => {
    const id = selfUsers.shift();
    if (!id) throw new Error('Add more users in beforeAll');
    return id;
  };

  const emailOf = async (userId: string): Promise<string> => {
    const rows: { email: string }[] = await db.query(
      `SELECT email FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0].email;
  };

  /** Starts a challenge and returns its id and the emailed code. */
  const startChallenge = async (userId: string) => {
    const res = await http()
      .post(`/users/${userId}/deletion-challenge`)
      .set('Cookie', cookieOf(userId))
      .expect(202);
    const { challengeId } = res.body as { challengeId: string };
    return { challengeId, code: mail.lastSecret(await emailOf(userId)) };
  };

  const confirm = (
    userId: string,
    key: string | undefined,
    body: object,
    /** `null`: no cookie at all. */
    cookie: string | null = cookieOf(userId),
  ) => {
    const req = http().post(`/users/${userId}/deletion-confirm`);
    if (key !== undefined) req.set('Idempotency-Key', key);
    if (cookie !== null) req.set('Cookie', cookie);
    return req.send(body);
  };

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  it('accepts, expires the cookies, and a repeat with the same key gets the same job without a session', async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChallenge(userId);
    const key = newKey();

    const res = await confirm(userId, key, { challengeId, code }).expect(202);
    expect(res.body).toEqual({
      jobId: key,
      status: 'queued',
      statusUrl: `/users/${userId}/deletion-status`,
    });
    const cookies = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    expect(cookies).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^access_token=;.*Max-Age=0/),
        expect.stringMatching(/^refresh_token=;.*Max-Age=0/),
      ]),
    );

    const users: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE id = $1`,
      [userId],
    );
    expect(users[0].status).toBe('deleting');
    const challenges: { consumed_reason: string }[] = await db.query(
      `SELECT consumed_reason FROM deletion_challenges WHERE id = $1`,
      [challengeId],
    );
    expect(challenges[0].consumed_reason).toBe('confirmed');

    // The session is dead now (`deleting`): a new key gets 401...
    expectError(
      await confirm(userId, newKey(), { challengeId, code }),
      401,
      'invalid_session',
    );
    // ...but the lost 202 can be fetched again with the same key, with the
    // old cookie or none at all.
    for (const cookie of [cookieOf(userId), null]) {
      const repeat = await confirm(
        userId,
        key,
        { challengeId, code },
        cookie,
      ).expect(202);
      expect(repeat.body).toEqual(res.body);
    }

    // The same key for another target: 409, before any session check.
    const other = nextSelfUser();
    expectError(
      await confirm(other, key, { challengeId, code }, null),
      409,
      'conflict',
    );
  });

  const reasonOf = async (challengeId: string): Promise<string | null> => {
    const rows: { consumed_reason: string | null }[] = await db.query(
      `SELECT consumed_reason FROM deletion_challenges WHERE id = $1`,
      [challengeId],
    );
    return rows[0].consumed_reason;
  };

  const adminPatch = (userId: string, body: object) =>
    http()
      .patch(`/users/${userId}`)
      .set('Cookie', cookieOf(adminId))
      .send(body)
      .expect(200);

  it('a block kills the emailed code: it does not work after an unblock', async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChallenge(userId);

    await adminPatch(userId, { status: 'blocked' });
    expect(await reasonOf(challengeId)).toBe('user_inactive');
    await adminPatch(userId, { status: 'active' });

    expectError(
      await confirm(userId, newKey(), { challengeId, code }),
      400,
      'bad_request',
    );
    const users: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE id = $1`,
      [userId],
    );
    expect(users[0].status).toBe('active');
  });

  it('a change that does not block leaves the code working', async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChallenge(userId);

    await adminPatch(userId, { displayName: 'Ann', status: 'active' });

    expect(await reasonOf(challengeId)).toBeNull();
    await confirm(userId, newKey(), { challengeId, code }).expect(202);
  });

  it('an admin deletion closes the open challenge as job_exists, not user_inactive', async () => {
    const userId = nextSelfUser();
    const { challengeId } = await startChallenge(userId);

    await http()
      .delete(`/users/${userId}`)
      .set('Cookie', cookieOf(adminId))
      .expect(202);

    expect(await reasonOf(challengeId)).toBe('job_exists');
  });

  it('validates the Idempotency-Key and the body shape (400)', async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChallenge(userId);

    expectError(
      await confirm(userId, undefined, { challengeId, code }),
      400,
      'bad_request',
    );
    expectError(
      await confirm(userId, '', { challengeId, code }),
      400,
      'bad_request',
    );
    expectError(
      await confirm(userId, newKey().toUpperCase(), { challengeId, code }),
      400,
      'bad_request',
    );
    expectError(
      await confirm(userId, newKey(), { challengeId, code, token: 'a.b' }),
      400,
      'bad_request',
    );
  });

  it('strips unknown body fields on resend and confirm', async () => {
    const userId = nextSelfUser();
    const { challengeId } = await startChallenge(userId);
    const resend = (body: object | string) =>
      http()
        .post(`/users/${userId}/deletion-challenge/resend`)
        .set('Cookie', cookieOf(userId))
        .set('Content-Type', 'application/json')
        .send(body);

    // Known fields are still checked, and a key may not repeat.
    expectError(
      await resend({ challengeId: 'not-a-uuid', foo: 1 }),
      400,
      'bad_request',
    );
    expectError(
      await resend(
        `{"challengeId":"${challengeId}","challengeId":"${challengeId}"}`,
      ),
      400,
      'bad_request',
    );

    await db.query(
      `UPDATE deletion_challenges
          SET last_sent_at = last_sent_at - interval '61 seconds'
        WHERE id = $1`,
      [challengeId],
    );
    await resend({ challengeId, foo: 1 }).expect(202);

    const code = mail.lastSecret(await emailOf(userId));
    const key = newKey();
    const res = await confirm(userId, key, {
      challengeId,
      code,
      foo: 1,
    }).expect(202);
    expect(res.body).toMatchObject({ jobId: key, status: 'queued' });
  });

  it("someone else's id: 403 ownership_denied; no session: 401", async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChallenge(userId);

    expectError(
      await confirm(userId, newKey(), { challengeId, code }, cookieOf(adminId)),
      403,
      'ownership_denied',
    );
    expectError(
      await confirm(userId, newKey(), { challengeId, code }, null),
      401,
      'invalid_session',
    );
  });
});
