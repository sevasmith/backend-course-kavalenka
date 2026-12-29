import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import sharp from 'sharp';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { LocalStorageAdapter } from '../src/core/storage/local-storage.adapter';
import { StorageCleanupWorker } from '../src/core/storage/storage-cleanup.worker';
import {
  STORAGE_ADAPTER,
  StorageAdapter,
  StorageDeleteResult,
  StorageListResult,
  StorageReadResult,
  StorageWriteResult,
} from '../src/core/storage/storage.types';
import { TokenService } from '../src/modules/auth/token.service';
import type { UserProfileResponse } from '../src/modules/users/dto/user-profile.dto';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Photo upload and removal (1.5 §1.3.4, §1.3.5) and the cleanup worker, in
 * the real app with local storage in a temp folder.
 *
 * The storage adapter is replaced by a thin wrapper around the real local
 * adapter, so a test can make `write()` answer `unavailable`, `delete()`
 * answer `unavailable` or `not_found`, or `read()` return a stream that fails,
 * without touching the files. The scheduler intervals are stopped: the tests
 * run the worker themselves, one tick at a time.
 */
const DB_NAME = 'app_e2e_users_photo';
const BASE_URL = 'https://api.example.test';

/** The real local adapter, with switches for what its methods answer. */
class SwitchableStorage implements StorageAdapter {
  /** `null`: the real write. Otherwise this result, without writing. */
  writeAnswer: StorageWriteResult['status'] | null = null;

  /** `null`: the real delete. Otherwise this result, without deleting. */
  deleteAnswer: StorageDeleteResult['status'] | null = null;

  /** `null`: the real read. Otherwise `found` with this stream. */
  readStream: Readable | null = null;

  constructor(private readonly inner: LocalStorageAdapter) {}

  read(key: string): Promise<StorageReadResult> {
    if (this.readStream !== null) {
      return Promise.resolve({ status: 'found', stream: this.readStream });
    }
    return this.inner.read(key);
  }

  write(key: string, data: Buffer): Promise<StorageWriteResult> {
    if (this.writeAnswer !== null) {
      return Promise.resolve({ status: this.writeAnswer });
    }
    return this.inner.write(key, data);
  }

  delete(key: string): Promise<StorageDeleteResult> {
    if (this.deleteAnswer !== null) {
      return Promise.resolve({ status: this.deleteAnswer });
    }
    return this.inner.delete(key);
  }

  list(prefix: string): Promise<StorageListResult> {
    return this.inner.list(prefix);
  }
}

interface CleanupJobRow {
  id: string;
  object_key: string;
  reason: string;
  status: string;
  attempts: number;
  next_attempt_at: Date;
  last_error_code: string | null;
}

describe('Users photo and cleanup (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let storageDir: string;
  let storage: SwitchableStorage;
  let worker: StorageCleanupWorker;

  let adminId: string;
  /** `user` role (`users@update`, no `update_any`). */
  let aliceId: string;
  let bobId: string;

  let emailCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', $2) RETURNING id`,
      [`user-${emailCounter}@users-photo.e2e.test`, status],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    storageDir = mkdtempSync(join(tmpdir(), 'users-photo-e2e-'));
    storage = new SwitchableStorage(new LocalStorageAdapter(storageDir));
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    aliceId = await insertUser();
    bobId = await insertUser();

    ({ app } = await createTestApp(
      {
        POSTGRES_DB: DB_NAME,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
        PUBLIC_API_BASE_URL: BASE_URL,
        STORAGE_DRIVER: 'local',
        STORAGE_LOCAL_DIR: storageDir,
        THROTTLE_GLOBAL_LIMIT: '1000',
        THROTTLE_USERS_WRITE_LIMIT: '1000',
      },
      [],
      [{ token: STORAGE_ADAPTER, value: storage }],
    ));

    // The tests drive the worker; a scheduled tick in between would change
    // the jobs under them.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }
    worker = app.get(StorageCleanupWorker);
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(storageDir, { recursive: true, force: true });
  });

  afterEach(() => {
    storage.writeAnswer = null;
    storage.deleteAnswer = null;
    storage.readStream = null;
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());

  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  /** A real image, generated, so the pipeline decodes it for real. */
  const makeImage = (format: 'png' | 'jpeg', width = 200, height = 120) =>
    sharp({
      create: {
        width,
        height,
        channels: 3,
        background: { r: 200, g: 80, b: 40 },
      },
    })
      .toFormat(format)
      .toBuffer();

  const putPhoto = (
    actorId: string,
    targetId: string,
    data: Buffer,
    contentType = 'image/png',
  ) =>
    http()
      .put(`/users/${targetId}/photo`)
      .set('Cookie', cookieOf(actorId))
      .attach('file', data, { filename: 'photo.png', contentType });

  const deletePhoto = (actorId: string, targetId: string) =>
    http().delete(`/users/${targetId}/photo`).set('Cookie', cookieOf(actorId));

  const profileOf = (res: request.Response) => res.body as UserProfileResponse;

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const userRow = async (id: string) => {
    const rows: { photo_key: string | null; updated_at: Date }[] =
      await db.query(`SELECT photo_key, updated_at FROM users WHERE id = $1`, [
        id,
      ]);
    return rows[0];
  };

  const jobsFor = (objectKey: string): Promise<CleanupJobRow[]> =>
    db.query(
      `SELECT id, object_key, reason, status, attempts, next_attempt_at,
              last_error_code
         FROM storage_cleanup_jobs WHERE object_key = $1`,
      [objectKey],
    );

  const jobById = async (id: string): Promise<CleanupJobRow> => {
    const rows: CleanupJobRow[] = await db.query(
      `SELECT id, object_key, reason, status, attempts, next_attempt_at,
              last_error_code
         FROM storage_cleanup_jobs WHERE id = $1`,
      [id],
    );
    return rows[0];
  };

  const jobCount = async (): Promise<number> => {
    const rows: { count: string }[] = await db.query(
      `SELECT count(*) AS count FROM storage_cleanup_jobs`,
    );
    return Number(rows[0].count);
  };

  /** A queued job for a key, due now, as the photo routes create it. */
  const queueJob = async (objectKey: string): Promise<string> => {
    const rows: { id: string }[] = await db.query(
      `INSERT INTO storage_cleanup_jobs (object_key, reason)
       VALUES ($1, 'photo_cleared') RETURNING id`,
      [objectKey],
    );
    return rows[0].id;
  };

  /** Skips the one-minute retry pause. */
  const makeDue = (jobId: string) =>
    db.query(
      `UPDATE storage_cleanup_jobs SET next_attempt_at = now() WHERE id = $1`,
      [jobId],
    );

  /** Only the given job is due, so other tests' jobs don't get in the way. */
  const parkOtherJobs = (jobId: string) =>
    db.query(
      `UPDATE storage_cleanup_jobs
          SET next_attempt_at = now() + interval '1 day'
        WHERE id <> $1 AND status = 'queued'`,
      [jobId],
    );

  // --- GET /users/{userId}/photo --------------------------------------------

  // The normal answers are in `users-read.e2e-spec.ts`. Here storage says
  // "found" and then fails, which only a replaced adapter can do.
  describe('GET /users/{userId}/photo when the storage stream fails', () => {
    const getPhoto = (userId: string) =>
      http().get(`/users/${userId}/photo`).set('Cookie', cookieOf(userId));

    it('answers 503 before the first byte, without the photo headers', async () => {
      await putPhoto(aliceId, aliceId, await makeImage('png')).expect(200);
      const stream = new Readable({
        read() {
          this.destroy(new Error('read ECONNRESET avatars/secret.webp'));
        },
      });
      storage.readStream = stream;

      const res = await getPhoto(aliceId);

      expectError(res, 503, 'service_unavailable');
      expect(res.headers['content-type']).toMatch(/application\/json/);
      expect(res.headers['cache-control']).toBeUndefined();
      expect(res.text).not.toContain('avatars');
      expect(stream.destroyed).toBe(true);

      storage.readStream = null;
      await getPhoto(aliceId).expect(200);
    });

    it('cuts the connection after the first byte, and the app keeps running', async () => {
      await putPhoto(aliceId, aliceId, await makeImage('png')).expect(200);
      const stream = new Readable({ read() {} });
      stream.push(Buffer.from('first bytes'));
      storage.readStream = stream;

      // `fetch` returns as soon as the headers are here, before the body.
      const res = await fetch(`${await app.getUrl()}/users/${aliceId}/photo`, {
        headers: { Cookie: cookieOf(aliceId) },
      });
      expect(res.status).toBe(200);

      // Too late for a 503: the client can only see a broken body.
      stream.destroy(new Error('read ECONNRESET'));
      await expect(res.arrayBuffer()).rejects.toThrow();
      expect(stream.destroyed).toBe(true);
      storage.readStream = null;
      await getPhoto(aliceId).expect(200);
    });
  });

  // --- PUT /users/{userId}/photo --------------------------------------------

  describe('PUT /users/{userId}/photo', () => {
    it('stores a real image as WebP and returns the profile with photoUrl', async () => {
      const res = await putPhoto(aliceId, aliceId, await makeImage('png'));

      expect(res.status).toBe(200);
      expect(profileOf(res)).toMatchObject({
        id: aliceId,
        photoUrl: `${BASE_URL}/users/${aliceId}/photo`,
      });
      expect(JSON.stringify(res.body)).not.toMatch(/avatars\/|photo_?key/i);

      const { photo_key: key } = await userRow(aliceId);
      expect(key).not.toBeNull();
      expect(existsSync(join(storageDir, key!))).toBe(true);

      // The stored object is a WebP within 1024×1024.
      const stored = await http()
        .get(`/users/${aliceId}/photo`)
        .set('Cookie', cookieOf(aliceId))
        .buffer(true)
        .parse((response, done) => {
          const chunks: Buffer[] = [];
          response.on('data', (chunk: Buffer) => chunks.push(chunk));
          response.on('end', () => done(null, Buffer.concat(chunks)));
        })
        .expect(200);
      const meta = await sharp(stored.body as Buffer).metadata();
      expect(meta.format).toBe('webp');
      expect(meta.width).toBe(200);
      expect(meta.exif).toBeUndefined();
    });

    it('replaces the photo and queues the old key as photo_replaced', async () => {
      await putPhoto(bobId, bobId, await makeImage('png')).expect(200);
      const { photo_key: oldKey } = await userRow(bobId);

      await putPhoto(
        bobId,
        bobId,
        await makeImage('jpeg'),
        'image/jpeg',
      ).expect(200);

      const { photo_key: newKey } = await userRow(bobId);
      expect(newKey).not.toBe(oldKey);
      const jobs = await jobsFor(oldKey!);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ reason: 'photo_replaced', attempts: 0 });
      // No job for the key the profile points to now.
      expect(await jobsFor(newKey!)).toHaveLength(0);
    });

    it('answers 415 for a file that is not an image, and changes nothing', async () => {
      const before = await userRow(bobId);

      const res = await putPhoto(
        bobId,
        bobId,
        Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
        'image/svg+xml',
      );

      expectError(res, 415, 'unsupported_media_type');
      expect(await userRow(bobId)).toEqual(before);
    });

    it('answers 415 when the declared type does not match the bytes', async () => {
      const res = await putPhoto(
        bobId,
        bobId,
        await makeImage('png'),
        'image/jpeg',
      );

      expectError(res, 415, 'unsupported_media_type');
    });

    it('answers 400 for an extra multipart part', async () => {
      const before = await userRow(bobId);

      const res = await http()
        .put(`/users/${bobId}/photo`)
        .set('Cookie', cookieOf(bobId))
        .field('note', 'hello')
        .attach('file', await makeImage('png'), {
          filename: 'photo.png',
          contentType: 'image/png',
        });

      expectError(res, 400, 'bad_request');
      expect(await userRow(bobId)).toEqual(before);
    });

    it('answers 400 for an image smaller than 64 px', async () => {
      expectError(
        await putPhoto(bobId, bobId, await makeImage('png', 32, 32)),
        400,
        'bad_request',
      );
    });

    it('answers 413 payload_too_large for a file over 5 MiB, and changes nothing', async () => {
      const userId = await insertUser();
      await putPhoto(adminId, userId, await makeImage('png')).expect(200);
      const before = await userRow(userId);
      const jobsBefore = await jobCount();

      const res = await putPhoto(
        adminId,
        userId,
        Buffer.alloc(5 * 1024 * 1024 + 1),
      );

      expectError(res, 413, 'payload_too_large');
      expect(await userRow(userId)).toEqual(before);
      expect(await jobCount()).toBe(jobsBefore);
    });

    it('answers 503 when storage cannot write, keeps the old photo and queues nothing', async () => {
      const userId = await insertUser();
      await putPhoto(adminId, userId, await makeImage('png')).expect(200);
      const before = await userRow(userId);
      const jobsBefore = await jobCount();
      storage.writeAnswer = 'unavailable';

      const res = await putPhoto(adminId, userId, await makeImage('png'));

      expectError(res, 503, 'service_unavailable');
      expect(await userRow(userId)).toEqual(before);
      expect(await jobCount()).toBe(jobsBefore);
    });

    it("answers 403 ownership_denied for someone else's photo without update_any", async () => {
      expectError(
        await putPhoto(aliceId, bobId, await makeImage('png')),
        403,
        'ownership_denied',
      );
    });
  });

  // --- DELETE /users/{userId}/photo -----------------------------------------

  describe('DELETE /users/{userId}/photo', () => {
    it('clears the photo with 204 and queues the key as photo_cleared', async () => {
      const userId = await insertUser();
      await putPhoto(adminId, userId, await makeImage('png')).expect(200);
      const { photo_key: key } = await userRow(userId);

      const res = await deletePhoto(adminId, userId).expect(204);

      expect(res.text).toBe('');
      expect((await userRow(userId)).photo_key).toBeNull();
      const jobs = await jobsFor(key!);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({ reason: 'photo_cleared' });
    });

    it('answers 204 again without changing updatedAt when there is no photo', async () => {
      const userId = await insertUser();
      await putPhoto(adminId, userId, await makeImage('png')).expect(200);
      await deletePhoto(adminId, userId).expect(204);
      const before = await userRow(userId);

      await deletePhoto(adminId, userId).expect(204);

      expect(await userRow(userId)).toEqual(before);
    });
  });

  // --- the cleanup worker ---------------------------------------------------

  describe('cleanup worker', () => {
    it('deletes the object of a queued job and marks it succeeded', async () => {
      const userId = await insertUser();
      await putPhoto(adminId, userId, await makeImage('png')).expect(200);
      const { photo_key: key } = await userRow(userId);
      await deletePhoto(adminId, userId).expect(204);
      const [job] = await jobsFor(key!);
      await parkOtherJobs(job.id);

      await worker.tick();

      expect(await jobById(job.id)).toMatchObject({
        status: 'succeeded',
        attempts: 0,
        last_error_code: null,
      });
      expect(existsSync(join(storageDir, key!))).toBe(false);
    });

    it('retries on storage failure, then fails after the fifth attempt', async () => {
      const jobId = await queueJob('avatars/failing-object.webp');
      await parkOtherJobs(jobId);
      storage.deleteAnswer = 'unavailable';

      for (let attempt = 1; attempt <= 4; attempt += 1) {
        const before = await jobById(jobId);

        await worker.tick();

        const after = await jobById(jobId);
        expect(after).toMatchObject({
          status: 'queued',
          attempts: attempt,
          last_error_code: 'storage_unavailable',
        });
        // The one-minute pause: not due again yet.
        expect(after.next_attempt_at.getTime()).toBeGreaterThan(
          before.next_attempt_at.getTime() + 50_000,
        );

        // Not due: another tick changes nothing.
        await worker.tick();
        expect((await jobById(jobId)).attempts).toBe(attempt);

        await makeDue(jobId);
      }

      await worker.tick();

      expect(await jobById(jobId)).toMatchObject({
        status: 'failed',
        attempts: 5,
        last_error_code: 'storage_unavailable',
      });

      // A failed job is never picked up again, even when storage is back.
      storage.deleteAnswer = null;
      await makeDue(jobId);
      await worker.tick();
      expect((await jobById(jobId)).status).toBe('failed');
    });

    it('counts not_found as success, also after a failure', async () => {
      const jobId = await queueJob('avatars/already-gone.webp');
      await parkOtherJobs(jobId);

      storage.deleteAnswer = 'unavailable';
      await worker.tick();
      expect(await jobById(jobId)).toMatchObject({
        status: 'queued',
        attempts: 1,
      });

      storage.deleteAnswer = 'not_found';
      await makeDue(jobId);
      await worker.tick();

      expect(await jobById(jobId)).toMatchObject({
        status: 'succeeded',
        attempts: 1,
        last_error_code: null,
      });
    });
  });
});
