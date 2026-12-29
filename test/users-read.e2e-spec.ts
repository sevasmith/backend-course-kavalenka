import { randomUUID } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import type { UserProfileResponse } from '../src/modules/users/dto/user-profile.dto';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Reading user data (1.4) in the real app: `GET /users/{userId}` and
 * `GET /users/{userId}/photo` with the real guards, database and local
 * storage (a temp folder).
 *
 * The 401 cases for a bad token or a non-active actor are the same chain as
 * every protected route; `authorization.e2e-spec.ts` and
 * `access-check.e2e-spec.ts` cover them and they are not repeated here.
 *
 * Photo upload comes in 1.5, so photos are put in storage and `photo_key`
 * is set directly.
 */
const DB_NAME = 'app_e2e_users_read';
const BASE_URL = 'https://api.example.test';
const WEBP_BYTES = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 fake-bytes');

describe('Users read (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let storageDir: string;

  /** Bootstrap admin: every `users` action, incl. `read_any`. */
  let adminId: string;
  /** `user` role (`users@read`, no `read_any`). */
  let aliceId: string;
  let bobId: string;
  /** `user` role, used only by the rate-limit tests (own counters). */
  let daveId: string;
  let erinId: string;
  /** Created after the bootstrap: no role, so no `users@read`. */
  let carolId: string;

  let emailCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, $2, $3) RETURNING id`,
      [
        `user-${emailCounter}@users-read.e2e.test`,
        // A deleted user has no hash (CHK_users_deleted_state).
        status === 'deleted' ? null : 'not-a-real-hash',
        status,
      ],
    );
    return rows[0].id;
  };

  /** Writes a photo object and stores its key, as 1.5 upload will. */
  const givePhoto = async (userId: string): Promise<string> => {
    const key = `photos/${userId}.webp`;
    mkdirSync(join(storageDir, 'photos'), { recursive: true });
    writeFileSync(join(storageDir, key), WEBP_BYTES);
    await db.query(`UPDATE users SET photo_key = $1 WHERE id = $2`, [
      key,
      userId,
    ]);
    return key;
  };

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'users-read-e2e-'));
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    aliceId = await insertUser();
    bobId = await insertUser();
    daveId = await insertUser();
    erinId = await insertUser();

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      PUBLIC_API_BASE_URL: BASE_URL,
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_DIR: storageDir,
      // The values from the theory, set here so `.env` can't change them.
      THROTTLE_USERS_READ_TTL: '60000',
      THROTTLE_USERS_READ_SELF_LIMIT: '120',
      THROTTLE_USERS_READ_FOREIGN_LIMIT: '60',
      THROTTLE_GLOBAL_LIMIT: '1000',
    }));

    carolId = await insertUser();
    await db.query(
      `UPDATE users SET display_name = 'Bob Builder' WHERE id = $1`,
      [bobId],
    );
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(storageDir, { recursive: true, force: true });
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());

  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  const readProfile = (actorId: string, targetId: string) =>
    http().get(`/users/${targetId}`).set('Cookie', cookieOf(actorId));

  const readPhoto = (actorId: string, targetId: string) =>
    http().get(`/users/${targetId}/photo`).set('Cookie', cookieOf(actorId));

  /** Supertest types the body as `any`. */
  const profileOf = (res: request.Response) => res.body as UserProfileResponse;

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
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

  // --- profile --------------------------------------------------------------

  describe('GET /users/{userId}', () => {
    it('returns the own profile with exactly the safe fields', async () => {
      const res = await readProfile(bobId, bobId).expect(200);

      expect(Object.keys(profileOf(res)).sort()).toEqual(PROFILE_FIELDS);
      expect(res.body).toMatchObject({
        id: bobId,
        displayName: 'Bob Builder',
        photoUrl: null,
        status: 'active',
      });
      // RFC 3339 in UTC.
      expect(profileOf(res).createdAt).toMatch(
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/,
      );
      expect(JSON.stringify(res.body)).not.toMatch(/password|hash|photo_?key/i);
    });

    it("returns someone else's profile to a user with users@read_any", async () => {
      const res = await readProfile(adminId, bobId).expect(200);

      expect(res.body).toMatchObject({ id: bobId, displayName: 'Bob Builder' });
    });

    it('gives the owner and the admin the same profile', async () => {
      const own = await readProfile(bobId, bobId).expect(200);
      const foreign = await readProfile(adminId, bobId).expect(200);

      expect(foreign.body).toEqual(own.body);
    });

    it('answers 403 permission_denied without users@read, even for own id', async () => {
      expectError(
        await readProfile(carolId, carolId),
        403,
        'permission_denied',
      );
      expectError(await readProfile(carolId, bobId), 403, 'permission_denied');
    });

    it('answers 403 ownership_denied without users@read_any', async () => {
      expectError(await readProfile(aliceId, bobId), 403, 'ownership_denied');
    });

    it('gives the same 403 for an existing and a made-up id', async () => {
      const existing = await readProfile(aliceId, bobId);
      const madeUpUuid = await readProfile(aliceId, randomUUID());
      const madeUpOther = await readProfile(aliceId, 'no-such-user');

      expect(existing.status).toBe(403);
      expect(madeUpUuid.status).toBe(403);
      expect(madeUpOther.status).toBe(403);
      expect(madeUpUuid.body).toEqual(existing.body);
      expect(madeUpOther.body).toEqual(existing.body);
    });

    it('answers 404 only after both rights pass', async () => {
      expectError(await readProfile(adminId, randomUUID()), 404, 'not_found');
      // A valid format that is not a UUID: 404, not a 500 from Postgres.
      expectError(await readProfile(adminId, 'abc'), 404, 'not_found');
    });

    it.each([
      ['a dot', 'a.b'],
      ['129 characters', 'a'.repeat(129)],
      ['a percent-encoded space', 'a%20b'],
    ])('answers 400 bad_request for an id with %s', async (_name, id) => {
      expectError(await readProfile(adminId, id), 400, 'bad_request');
    });

    it('answers 400 for a bad id before checking the session', async () => {
      const res = await http().get('/users/a.b');

      expectError(res, 400, 'bad_request');
    });

    it('answers 401 invalid_session without a cookie', async () => {
      expectError(await http().get(`/users/${bobId}`), 401, 'invalid_session');
    });

    describe('a target in each status', () => {
      it.each([
        ['pending', true],
        ['active', true],
        ['blocked', true],
        ['deleting', false],
        ['deleted', false],
      ])('%s: 200, photoUrl only if servable', async (status, hasUrl) => {
        const targetId = await insertUser(status);
        // A deleted user cannot keep a photo (CHK_users_deleted_state).
        if (status !== 'deleted') await givePhoto(targetId);

        const res = await readProfile(adminId, targetId).expect(200);

        expect(profileOf(res).status).toBe(status);
        expect(profileOf(res).photoUrl).toBe(
          hasUrl ? `${BASE_URL}/users/${targetId}/photo` : null,
        );
      });
    });
  });

  // --- photo ----------------------------------------------------------------

  describe('GET /users/{userId}/photo', () => {
    it('streams the own photo with the WebP headers', async () => {
      // Alice has `users@read` only: her own photo needs nothing more.
      await givePhoto(aliceId);

      const res = await readPhoto(aliceId, aliceId)
        .buffer(true)
        .parse((response, done) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => done(null, Buffer.concat(chunks)));
        });

      expect(res.status).toBe(200);
      expect(res.headers['content-type']).toBe('image/webp');
      expect(res.headers['x-content-type-options']).toBe('nosniff');
      expect(res.headers['cache-control']).toBe('private, max-age=300');
      expect(Buffer.compare(res.body as Buffer, WEBP_BYTES)).toBe(0);
    });

    it("streams someone else's photo to a user with users@read_any", async () => {
      const targetId = await insertUser();
      await givePhoto(targetId);

      const res = await readPhoto(adminId, targetId).expect(200);

      expect(res.headers['content-type']).toBe('image/webp');
    });

    it('answers 403 ownership_denied without users@read_any, same for a made-up id', async () => {
      const targetId = await insertUser();
      await givePhoto(targetId);

      const existing = await readPhoto(aliceId, targetId);
      const madeUp = await readPhoto(aliceId, randomUUID());

      expectError(existing, 403, 'ownership_denied');
      expect(madeUp.body).toEqual(existing.body);
    });

    it('answers 403 permission_denied without users@read', async () => {
      expectError(await readPhoto(carolId, carolId), 403, 'permission_denied');
    });

    it('answers 404 when the photo is not set', async () => {
      const res = await readPhoto(adminId, bobId);

      expectError(res, 404, 'not_found');
      expect(res.headers['content-type']).toMatch(/application\/json/);
    });

    it('answers 404 for a user that does not exist', async () => {
      expectError(await readPhoto(adminId, randomUUID()), 404, 'not_found');
    });

    // Not `deleted`: the database does not let a deleted user keep a photo.
    it.each(['deleting'])(
      'answers 404 for a %s user even when the object exists',
      async (status) => {
        const targetId = await insertUser(status);
        await givePhoto(targetId);

        expectError(await readPhoto(adminId, targetId), 404, 'not_found');
      },
    );

    it.each(['pending', 'blocked'])(
      'serves the photo of a %s user',
      async (status) => {
        const targetId = await insertUser(status);
        await givePhoto(targetId);

        await readPhoto(adminId, targetId).expect(200);
      },
    );

    it('answers 503 when the key is set but the object is missing', async () => {
      const targetId = await insertUser();
      await db.query(`UPDATE users SET photo_key = $1 WHERE id = $2`, [
        `photos/missing-${targetId}.webp`,
        targetId,
      ]);

      const res = await readPhoto(adminId, targetId);

      expectError(res, 503, 'service_unavailable');
      expect(JSON.stringify(res.body)).not.toMatch(/photos\/|missing|\.webp/);
    });
  });

  // --- outages --------------------------------------------------------------

  describe('503 service_unavailable', () => {
    it('when storage is down, then recovers', async () => {
      const targetId = await insertUser();
      await givePhoto(targetId);
      await readPhoto(adminId, targetId).expect(200);

      // The root folder disappears: the adapter can't read anything.
      const hidden = `${storageDir}-hidden`;
      renameSync(storageDir, hidden);
      try {
        const res = await readPhoto(adminId, targetId);

        expectError(res, 503, 'service_unavailable');
        expect(JSON.stringify(res.body)).not.toContain(storageDir);
      } finally {
        renameSync(hidden, storageDir);
      }

      await readPhoto(adminId, targetId).expect(200);
    });

    // Renaming a column the read needs makes its query fail for real, while
    // the access check (it reads only `id` and `status`) still works.
    it.each([
      ['profile', 'display_name', readProfile],
      ['photo', 'photo_key', readPhoto],
    ] as const)(
      'when the database fails on the %s read, then recovers',
      async (_name, column, read) => {
        await db.query(
          `ALTER TABLE users RENAME COLUMN ${column} TO ${column}_hidden`,
        );
        try {
          const res = await read(adminId, bobId);

          expectError(res, 503, 'service_unavailable');
          expect(JSON.stringify(res.body)).not.toMatch(
            new RegExp(`${column}|relation|column|${bobId}`),
          );
        } finally {
          await db.query(
            `ALTER TABLE users RENAME COLUMN ${column}_hidden TO ${column}`,
          );
        }

        await readProfile(adminId, bobId).expect(200);
      },
    );
  });

  // --- rate limits ----------------------------------------------------------

  describe('429 rate_limit_exceeded', () => {
    const repeat = async (times: number, send: () => request.Test) => {
      for (let i = 0; i < times; i += 1) {
        const res = await send();
        expect(res.status).not.toBe(429);
      }
    };

    it('allows 120 own reads a minute, then 429', async () => {
      await repeat(120, () => readProfile(daveId, daveId));

      const res = await readProfile(daveId, daveId);

      expectError(res, 429, 'rate_limit_exceeded');
      expect(
        (res.body as { retryAfterSeconds: number }).retryAfterSeconds,
      ).toBeGreaterThanOrEqual(1);
    });

    it("allows 60 reads of someone else's data a minute, then 429", async () => {
      // Erin lacks `read_any`: each read is a 403, but the limit is checked
      // first, so it still counts.
      await repeat(60, () => readProfile(erinId, bobId));

      expectError(await readProfile(erinId, bobId), 429, 'rate_limit_exceeded');
      // The photo route shares the same per-user counter.
      expectError(await readPhoto(erinId, bobId), 429, 'rate_limit_exceeded');
    });

    it('keeps own and foreign limits apart', async () => {
      // Erin used up the foreign limit above; own reads still pass.
      await readProfile(erinId, erinId).expect(200);
    });
  });
});
