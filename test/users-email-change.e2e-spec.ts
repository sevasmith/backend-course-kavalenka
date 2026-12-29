import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import type { UserProfileResponse } from '../src/modules/users/dto/user-profile.dto';
import { createTestApp, FakeMailService } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Self email change with an OTP (1.5 §1.3.2, §1.3.3) in the real app.
 *
 * Covers the race (two users confirm the same new address at once: the
 * unique index picks one winner, the loser gets 409) and the fifth wrong
 * OTP. The fake mailer keeps the code sent to each new address.
 */
const DB_NAME = 'app_e2e_users_email_change';
const DOMAIN = 'users-email-change.e2e.test';

interface ChallengeRow {
  id: string;
  attempts: number;
  consumed_at: Date | null;
  consumed_reason: string | null;
}

describe('Users email change (e2e)', () => {
  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;

  let adminId: string;
  /** `user` role (`users@update`), each test takes fresh ones. */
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
    // Created before the bootstrap, so they get the `user` role.
    for (let i = 0; i < 7; i += 1) {
      selfUsers.push(await insertUser());
    }

    ({ app, mail } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      EMAIL_CHANGE_METHOD: 'otp',
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
      THROTTLE_EMAIL_CHANGE_LIMIT: '1000',
    }));
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());

  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  const nextSelfUser = (): string => {
    const id = selfUsers.shift();
    if (!id) throw new Error('Add more users in beforeAll');
    return id;
  };

  const start = (userId: string, newEmail: string) =>
    http()
      .post(`/users/${userId}/email-change`)
      .set('Cookie', cookieOf(userId))
      .send({ newEmail });

  const confirm = (userId: string, challengeId: string, code: string) =>
    http()
      .post(`/users/${userId}/email-change/confirm`)
      .set('Cookie', cookieOf(userId))
      .send({ challengeId, code });

  /** Starts a change and returns the challenge id and the emailed code. */
  const startChange = async (userId: string, newEmail: string) => {
    const res = await start(userId, newEmail).expect(202);
    const { challengeId } = res.body as { challengeId: string };
    return { challengeId, code: mail.lastSecret(newEmail) };
  };

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const challengeRow = async (id: string): Promise<ChallengeRow> => {
    const rows: ChallengeRow[] = await db.query(
      `SELECT id, attempts, consumed_at, consumed_reason
         FROM email_change_challenges WHERE id = $1`,
      [id],
    );
    return rows[0];
  };

  const emailOf = async (userId: string): Promise<string> => {
    const rows: { email: string }[] = await db.query(
      `SELECT email FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0].email;
  };

  const wrongCodeFor = (code: string) =>
    code === '000000' ? '111111' : '000000';

  // --- the happy path -------------------------------------------------------

  it('sends a code to the new address and changes the email on confirm', async () => {
    const userId = nextSelfUser();
    const newEmail = `fresh@${DOMAIN}`;

    const started = await start(userId, newEmail).expect(202);
    expect(started.body).toEqual({
      confirmationRequired: true,
      method: 'otp',
      challengeId: expect.any(String) as string,
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    });
    const code = mail.lastSecret(newEmail);
    expect(JSON.stringify(started.body)).not.toContain(code);

    const { challengeId } = started.body as { challengeId: string };
    const res = await confirm(userId, challengeId, code).expect(200);

    expect((res.body as UserProfileResponse).email).toBe(newEmail);
    expect(await challengeRow(challengeId)).toMatchObject({
      consumed_reason: 'confirmed',
    });
  });

  // --- the race -------------------------------------------------------------

  it('lets exactly one of two concurrent confirms take the same address; the loser gets 409', async () => {
    const firstId = nextSelfUser();
    const secondId = nextSelfUser();
    const target = `contested@${DOMAIN}`;

    // Nobody has the address yet, so both pass the early check. The code
    // goes to the same mailbox, so read it right after each start.
    const first = await startChange(firstId, target);
    const second = await startChange(secondId, target);

    const results = await Promise.all([
      confirm(firstId, first.challengeId, first.code),
      confirm(secondId, second.challengeId, second.code),
    ]);

    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([200, 409]);

    const winnerIndex = results.findIndex((res) => res.status === 200);
    const loser = results[1 - winnerIndex];
    expectError(loser, 409, 'conflict');

    const [winnerId, loserId] =
      winnerIndex === 0 ? [firstId, secondId] : [secondId, firstId];
    const [winnerChallenge, loserChallenge] =
      winnerIndex === 0
        ? [first.challengeId, second.challengeId]
        : [second.challengeId, first.challengeId];

    expect(await emailOf(winnerId)).toBe(target);
    expect(await emailOf(loserId)).not.toBe(target);
    expect(await challengeRow(winnerChallenge)).toMatchObject({
      consumed_reason: 'confirmed',
    });
    expect(await challengeRow(loserChallenge)).toMatchObject({
      consumed_reason: 'email_conflict',
    });

    // A repeated confirm of the loser does not start another conflict: the
    // challenge is consumed, still 409.
    expectError(
      await confirm(
        loserId,
        loserChallenge,
        loserId === firstId ? first.code : second.code,
      ),
      409,
      'conflict',
    );
  });

  // --- the fifth OTP --------------------------------------------------------

  it('counts four wrong codes, consumes the challenge on the fifth, then refuses the right code', async () => {
    const userId = nextSelfUser();
    const newEmail = `five-tries@${DOMAIN}`;
    const { challengeId, code } = await startChange(userId, newEmail);
    const wrong = wrongCodeFor(code);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      expectError(
        await confirm(userId, challengeId, wrong),
        400,
        'bad_request',
      );
      expect(await challengeRow(challengeId)).toMatchObject({
        attempts: attempt,
        consumed_at: null,
      });
    }

    const fifth = await confirm(userId, challengeId, wrong);
    expectError(fifth, 400, 'bad_request');
    expect((fifth.body as { message: string }).message).toMatch(
      /too many incorrect/i,
    );
    const row = await challengeRow(challengeId);
    expect(row).toMatchObject({
      attempts: 5,
      consumed_reason: 'attempts_exhausted',
    });
    expect(row.consumed_at).not.toBeNull();

    // The right code no longer works: the next request is a 429.
    expectError(
      await confirm(userId, challengeId, code),
      429,
      'rate_limit_exceeded',
    );
    expect(await emailOf(userId)).not.toBe(newEmail);
  });

  it('still accepts the right code as the fifth entry', async () => {
    const userId = nextSelfUser();
    const newEmail = `fifth-ok@${DOMAIN}`;
    const { challengeId, code } = await startChange(userId, newEmail);

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      await confirm(userId, challengeId, wrongCodeFor(code)).expect(400);
    }

    await confirm(userId, challengeId, code).expect(200);
    expect(await emailOf(userId)).toBe(newEmail);
  });

  // --- Self only / admin override -------------------------------------------

  it("answers 403 ownership_denied for someone else's id, even for an admin", async () => {
    const userId = nextSelfUser();

    expectError(
      await http()
        .post(`/users/${userId}/email-change`)
        .set('Cookie', cookieOf(adminId))
        .send({ newEmail: `admin-try@${DOMAIN}` }),
      403,
      'ownership_denied',
    );
  });

  it('cancels an open Self change when an admin sets the email directly', async () => {
    const userId = nextSelfUser();
    const { challengeId, code } = await startChange(
      userId,
      `self-pick@${DOMAIN}`,
    );

    await http()
      .patch(`/users/${userId}`)
      .set('Cookie', cookieOf(adminId))
      .send({ email: `admin-pick@${DOMAIN}` })
      .expect(200);

    expect(await challengeRow(challengeId)).toMatchObject({
      consumed_reason: 'admin_override',
    });
    expectError(await confirm(userId, challengeId, code), 409, 'conflict');
    expect(await emailOf(userId)).toBe(`admin-pick@${DOMAIN}`);
  });
});
