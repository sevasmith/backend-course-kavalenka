import { randomBytes, randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { createTestApp, FakeMailService } from './create-test-app';

interface PendingBody {
  confirmationRequired: true;
  method: string;
  attemptId: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

/** Expects a 202 and returns its body typed (supertest gives `any`). */
const accepted = async (req: request.Test): Promise<PendingBody> =>
  (await req.expect(202)).body as PendingBody;

/**
 * Registration with magic link confirmation against the real database. The
 * addresses use their own domain, so the cleanup does not touch other files.
 */
describe('Registration with magic link (e2e)', () => {
  const password = 'secret12';

  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;

  beforeAll(async () => {
    ({ app, mail } = await createTestApp({
      REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'true',
      REGISTRATION_EMAIL_CONFIRMATION_METHOD: 'magic_link',
      REGISTRATION_CONFIRM_URL: 'http://localhost:3000/register/confirm',
      // High enough that the IP limits never get in the way here.
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_REGISTRATION_LIMIT: '1000',
    }));
    db = app.get(DataSource);
  });

  afterAll(async () => {
    await db.query(`DELETE FROM users WHERE email LIKE '%@magic.e2e.test'`);
    await app.close();
  });

  const http = () => request(app.getHttpServer());
  const newEmail = () => `user-${randomUUID()}@magic.e2e.test`;

  const register = (email: string) =>
    http().post('/auth/register').send({ email, password });
  const confirm = (token: string) =>
    http().post('/auth/register/confirm').send({ token });
  const resend = (email: string) =>
    http().post('/auth/register/resend').send({ email });

  /** Pretends the last email went out more than 60 seconds ago. */
  const allowResend = (attemptId: string) =>
    db.query(
      `UPDATE registration_challenges
       SET last_sent_at = now() - interval '61 seconds'
       WHERE id = $1`,
      [attemptId],
    );

  const statusOf = async (email: string) => {
    const rows: { status: string }[] = await db.query(
      `SELECT status FROM users WHERE email = $1`,
      [email],
    );
    return rows[0].status;
  };

  const challenge = async (attemptId: string) => {
    const rows: {
      attempts: number;
      consumed_reason: string | null;
    }[] = await db.query(
      `SELECT attempts, consumed_reason
         FROM registration_challenges WHERE id = $1`,
      [attemptId],
    );
    return rows[0];
  };

  const newSecret = () => randomBytes(32).toString('base64url');

  it('registers a pending user and activates it with the emailed token', async () => {
    const email = newEmail();

    const registered = await accepted(register(email));
    expect(registered).toMatchObject({
      confirmationRequired: true,
      method: 'magic_link',
      expiresInSeconds: 600,
      resendAfterSeconds: 60,
    });

    // `attemptId.secret`, like the login link; the 202 has no secret.
    const token = mail.lastSecret(email);
    const [attemptId, secret, ...rest] = token.split('.');
    expect(attemptId).toBe(registered.attemptId);
    expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(rest).toHaveLength(0);
    expect(JSON.stringify(registered)).not.toContain(secret);
    expect(await statusOf(email)).toBe('pending');

    const confirmed = await confirm(token).expect(200);
    expect(confirmed.body).toEqual({
      id: expect.any(String) as string,
      email,
      displayName: null,
      photoUrl: null,
      status: 'active',
      createdAt: expect.stringMatching(/Z$/) as string,
      updatedAt: expect.stringMatching(/Z$/) as string,
    });
    expect(await statusOf(email)).toBe('active');
  });

  it('accepts a token only once', async () => {
    const email = newEmail();
    await register(email).expect(202);
    const token = mail.lastSecret(email);

    await confirm(token).expect(200);
    await confirm(token).expect(400);
  });

  it('does not activate the account when the link is opened with GET', async () => {
    const email = newEmail();
    await register(email).expect(202);
    const token = mail.lastSecret(email);

    await http().get(`/auth/register/confirm?token=${token}`).expect(404);

    expect(await statusOf(email)).toBe('pending');
    await confirm(token).expect(200);
  });

  it('gives one and the same 400 for every token that does not work', async () => {
    const usedEmail = newEmail();
    await register(usedEmail).expect(202);
    const usedToken = mail.lastSecret(usedEmail);
    await confirm(usedToken).expect(200);

    const email = newEmail();
    const { attemptId } = await accepted(register(email));
    const secret = mail.lastSecret(email).split('.')[1];

    const bodies: unknown[] = [];
    for (const token of [
      // An attempt that does not exist.
      `${randomUUID()}.${newSecret()}`,
      // The secret of another attempt.
      `${attemptId}.${newSecret()}`,
      `${attemptId}.${usedToken.split('.')[1]}`,
      // Already used.
      usedToken,
      // Malformed ids and secrets never reach the database.
      `not-a-uuid.${secret}`,
      `${attemptId}.${secret}x`,
      `${attemptId}.${secret}.x`,
      `${attemptId}.`,
      // The format before `attemptId.secret`: the secret alone.
      secret,
    ]) {
      const res = await confirm(token).expect(400);
      bodies.push(res.body);
    }

    expect(bodies[0]).toMatchObject({
      code: 'bad_request',
      message: 'Invalid or expired confirmation code or token',
    });
    for (const body of bodies) {
      expect(body).toEqual(bodies[0]);
    }
    expect(await statusOf(email)).toBe('pending');
  });

  it('a wrong secret is not counted: the real link works after many of them', async () => {
    const email = newEmail();
    const { attemptId } = await accepted(register(email));

    for (let i = 0; i < 6; i += 1) {
      await confirm(`${attemptId}.${newSecret()}`).expect(400);
    }
    expect(await challenge(attemptId)).toEqual({
      attempts: 0,
      consumed_reason: null,
    });

    await confirm(mail.lastSecret(email)).expect(200);
    expect(await challenge(attemptId)).toEqual({
      attempts: 0,
      consumed_reason: 'confirmed',
    });
  });

  it('two parallel confirmations of one link: only one succeeds', async () => {
    const email = newEmail();
    await register(email).expect(202);
    const token = mail.lastSecret(email);

    const answers = await Promise.all([confirm(token), confirm(token)]);

    expect(answers.map((res) => res.status).sort()).toEqual([200, 400]);
  });

  it('returns 400 for an expired token', async () => {
    const email = newEmail();
    const body = await accepted(register(email));
    await db.query(
      `UPDATE registration_challenges SET expires_at = now() - interval '1 second' WHERE id = $1`,
      [body.attemptId],
    );

    await confirm(mail.lastSecret(email)).expect(400);
    expect(await statusOf(email)).toBe('pending');
  });

  it('replaces the link on resend: the old token stops working, the new one confirms', async () => {
    const email = newEmail();
    const first = await accepted(register(email));
    const oldToken = mail.lastSecret(email);
    await allowResend(first.attemptId);

    const second = await accepted(resend(email));
    expect(second.method).toBe('magic_link');
    const newToken = mail.lastSecret(email);
    expect(newToken).not.toBe(oldToken);

    await confirm(oldToken).expect(400);
    await confirm(newToken).expect(200);
  });
});
