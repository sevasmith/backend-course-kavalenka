import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import type { UserProfileResponse } from '../src/modules/users/dto/user-profile.dto';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Changing a profile (1.5 §1.3.1) in the real app: `PATCH /users/{userId}`
 * with the real guards, RBAC and database.
 *
 * Covers the field allowlist, Self vs Admin, and the rule that blocking
 * can't leave the system without an active `rbac@manage` holder.
 */
const DB_NAME = 'app_e2e_users_update';
const DOMAIN = 'users-update.e2e.test';

describe('Users update (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  /** Bootstrap admin: every `users` action and `rbac@manage`. */
  let adminId: string;
  /** `user` role: `users@update`, no `update_any`. */
  let aliceId: string;
  let bobId: string;

  let emailCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, $2, $3) RETURNING id`,
      [
        `user-${emailCounter}@${DOMAIN}`,
        // A deleted user has no hash (CHK_users_deleted_state).
        status === 'deleted' ? null : 'not-a-real-hash',
        status,
      ],
    );
    return rows[0].id;
  };

  /**
   * A fresh active user with the `user` role, for a Self test that needs its
   * own state. The bootstrap gives the role only to users that exist at
   * startup, so a user inserted later gets it here. The policy version is
   * bumped so the cached RBAC snapshot reloads with the new role.
   */
  const insertSelfUser = async (): Promise<string> => {
    const id = await insertUser();
    await db.query(
      `INSERT INTO user_roles (user_id, role_id)
       SELECT $1, id FROM roles WHERE name = 'user'`,
      [id],
    );
    await db.query(
      `UPDATE rbac_policy_state SET version = version + 1 WHERE id = 1`,
    );
    return id;
  };

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    aliceId = await insertUser();
    bobId = await insertUser();

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      THROTTLE_GLOBAL_LIMIT: '1000',
      THROTTLE_USERS_WRITE_LIMIT: '1000',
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

  const patch = (actorId: string, targetId: string, body: unknown) =>
    http()
      .patch(`/users/${targetId}`)
      .set('Cookie', cookieOf(actorId))
      .send(body as object);

  /** A raw JSON string, for bodies `send()` can't build (a repeated key). */
  const patchRaw = (actorId: string, targetId: string, json: string) =>
    http()
      .patch(`/users/${targetId}`)
      .set('Cookie', cookieOf(actorId))
      .set('Content-Type', 'application/json')
      .send(json);

  const profileOf = (res: request.Response) => res.body as UserProfileResponse;

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const userRow = async (id: string) => {
    const rows: {
      email: string;
      display_name: string | null;
      status: string;
      updated_at: Date;
    }[] = await db.query(
      `SELECT email, display_name, status, updated_at FROM users WHERE id = $1`,
      [id],
    );
    return rows[0];
  };

  const PROFILE_FIELDS = [
    'createdAt',
    'displayName',
    'email',
    'id',
    'photoUrl',
    'status',
    'updatedAt',
  ];

  // --- the field allowlist --------------------------------------------------

  describe('field allowlist', () => {
    it.each([
      ['an empty body', {}],
      ['an unknown field', { displayName: 'Ann', nickname: 'a' }],
      ['a forbidden field (id)', { id: randomUUID() }],
      ['a forbidden field (passwordHash)', { passwordHash: 'x' }],
      ['a forbidden field (updatedAt)', { updatedAt: '2020-01-01T00:00:00Z' }],
      ['email: null', { email: null }],
      ['status: null', { status: null }],
      ['a status other than active/blocked', { status: 'deleted' }],
      ['a name that is empty after trimming', { displayName: ' 　 ' }],
      ['a name with a control character', { displayName: 'Ann\u0007' }],
      ['an array body', [{ displayName: 'Ann' }]],
    ])('answers 400 bad_request for %s', async (_name, body) => {
      const before = await userRow(adminId);

      expectError(await patch(adminId, adminId, body), 400, 'bad_request');

      expect(await userRow(adminId)).toEqual(before);
    });

    it('answers 400 bad_request for a repeated JSON key', async () => {
      const userId = await insertSelfUser();

      const res = await patchRaw(
        userId,
        userId,
        '{"displayName":"Ann","displayName":"Eve"}',
      );

      expectError(res, 400, 'bad_request');
      expect((await userRow(userId)).display_name).toBeNull();
    });

    it('changes a valid displayName and returns exactly the safe profile', async () => {
      // Trimmed and NFC-normalized: "e" + combining acute becomes "é".
      const res = await patch(aliceId, aliceId, {
        displayName: '  René Ann  ',
      }).expect(200);

      expect(Object.keys(profileOf(res)).sort()).toEqual(PROFILE_FIELDS);
      expect(res.body).toMatchObject({
        id: aliceId,
        displayName: 'René Ann',
        status: 'active',
        photoUrl: null,
      });
      expect(JSON.stringify(res.body)).not.toMatch(/password|hash|photo_?key/i);
      expect((await userRow(aliceId)).display_name).toBe('René Ann');
    });

    it('keeps updatedAt on a no-op', async () => {
      const userId = await insertSelfUser();
      await patch(userId, userId, { displayName: 'Bob' }).expect(200);
      const before = await userRow(userId);

      const res = await patch(userId, userId, { displayName: ' Bob ' }).expect(
        200,
      );

      expect(profileOf(res).updatedAt).toBe(before.updated_at.toISOString());
      expect((await userRow(userId)).updated_at).toEqual(before.updated_at);
    });

    it('moves updatedAt on a real change, and null clears the name', async () => {
      const userId = await insertSelfUser();
      // A name to clear, and an updated_at clearly in the past, so the
      // check can't flake when both writes land in the same millisecond.
      const past = new Date('2020-01-01T00:00:00Z');
      await db.query(
        `UPDATE users SET display_name = 'Bob', updated_at = $2 WHERE id = $1`,
        [userId, past],
      );

      const res = await patch(userId, userId, { displayName: null }).expect(
        200,
      );

      expect(profileOf(res).displayName).toBeNull();
      expect(new Date(profileOf(res).updatedAt).getTime()).toBeGreaterThan(
        past.getTime(),
      );
      expect((await userRow(userId)).display_name).toBeNull();
    });
  });

  // --- Self vs Admin --------------------------------------------------------

  describe('Self vs Admin', () => {
    it('lets Self change their own displayName', async () => {
      const userId = await insertSelfUser();

      const res = await patch(userId, userId, { displayName: 'Bobby' }).expect(
        200,
      );

      expect(profileOf(res)).toMatchObject({
        id: userId,
        displayName: 'Bobby',
      });
    });

    it.each([
      ['email', { email: `new-self@${DOMAIN}` }],
      ['status', { status: 'blocked' }],
      ['email with a name', { displayName: 'B', email: `x@${DOMAIN}` }],
    ])(
      'answers 403 permission_denied when Self sends %s',
      async (_name, body) => {
        const before = await userRow(bobId);

        expectError(await patch(bobId, bobId, body), 403, 'permission_denied');

        expect(await userRow(bobId)).toEqual(before);
      },
    );

    it("answers 403 ownership_denied for someone else's profile, same for a made-up id", async () => {
      const targetId = await insertUser();
      const before = await userRow(targetId);

      const existing = await patch(aliceId, targetId, {
        displayName: 'Hacked',
      });
      const madeUp = await patch(aliceId, randomUUID(), { displayName: 'X' });

      expectError(existing, 403, 'ownership_denied');
      expect(madeUp.body).toEqual(existing.body);
      expect(await userRow(targetId)).toEqual(before);
    });

    it("lets an admin with users@update_any change someone's email and status", async () => {
      const targetId = await insertUser();

      const res = await patch(adminId, targetId, {
        displayName: 'Target',
        email: `  Moved+Tag@${DOMAIN.toUpperCase()} `,
        status: 'blocked',
      }).expect(200);

      expect(profileOf(res)).toMatchObject({
        id: targetId,
        displayName: 'Target',
        email: `moved+tag@${DOMAIN}`,
        status: 'blocked',
      });

      // A blocked user is no longer authenticated.
      expectError(
        await patch(targetId, targetId, { displayName: 'Me' }),
        401,
        'invalid_session',
      );

      const back = await patch(adminId, targetId, { status: 'active' }).expect(
        200,
      );
      expect(profileOf(back).status).toBe('active');
    });

    it('treats the current email as a no-op for an admin', async () => {
      const targetId = await insertUser();
      const before = await userRow(targetId);

      const res = await patch(adminId, targetId, {
        email: before.email.toUpperCase(),
      }).expect(200);

      expect(profileOf(res).updatedAt).toBe(before.updated_at.toISOString());
    });

    it('answers 409 conflict for an email another user has', async () => {
      const targetId = await insertUser();
      const taken = (await userRow(bobId)).email;

      expectError(
        await patch(adminId, targetId, { email: taken }),
        409,
        'conflict',
      );
    });

    it('answers 404 not_found for a missing user, only after the rights', async () => {
      expectError(
        await patch(adminId, randomUUID(), { displayName: 'X' }),
        404,
        'not_found',
      );
    });

    it.each(['pending', 'deleting', 'deleted'])(
      'answers 409 conflict for a %s target',
      async (status) => {
        const targetId = await insertUser(status);

        expectError(
          await patch(adminId, targetId, { displayName: 'X' }),
          409,
          'conflict',
        );
      },
    );
  });

  // --- the last active rbac@manage holder -----------------------------------

  describe('the last active rbac@manage holder', () => {
    const giveAdminRole = (userId: string) =>
      db.query(
        `INSERT INTO user_roles (user_id, role_id)
         SELECT $1, id FROM roles WHERE name = 'admin'`,
        [userId],
      );

    it('answers 409 when the admin blocks themselves as the only holder', async () => {
      const res = await patch(adminId, adminId, { status: 'blocked' });

      expectError(res, 409, 'conflict');
      expect((await userRow(adminId)).status).toBe('active');
    });

    it('allows blocking a holder while another active one remains, then counts only active holders', async () => {
      const secondAdminId = await insertUser();
      await giveAdminRole(secondAdminId);

      // The bootstrap admin is still active, so the second one can go.
      await patch(adminId, secondAdminId, { status: 'blocked' }).expect(200);

      // The second holder is blocked: it no longer counts.
      expectError(
        await patch(adminId, adminId, { status: 'blocked' }),
        409,
        'conflict',
      );
      expect((await userRow(adminId)).status).toBe('active');
    });
  });
});
