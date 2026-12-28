import {
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes, randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { LocalStorageAdapter } from '../src/core/storage/local-storage.adapter';
import {
  STORAGE_ADAPTER,
  StorageAdapter,
  StorageDeleteResult,
  StorageListResult,
  StorageReadResult,
  StorageWriteResult,
} from '../src/core/storage/storage.types';
import { TokenService } from '../src/modules/auth/token.service';
import { generateSavedResultKey } from '../src/modules/transformations/saved-result-key';
import { TransformationPendingArea } from '../src/modules/transformations/transformation-pending-area';
import { DeletionWorker } from '../src/modules/users/deletion.worker';
import { ProfilePhotoEraser } from '../src/modules/users/profile-photo.eraser';
import { createTestApp, FakeMailService } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The whole deletion (1.6 §1.3.2, §1.3.5, §1.3.6) in the real app: Self
 * acceptance with a real login, the worker run by the test one pass at a
 * time (the scheduler intervals are stopped), the photo in local storage in
 * a temp folder, the tombstone, and the old email free again.
 *
 * The storage adapter wraps the real local one, so a test can make
 * `delete()` answer `unavailable` (the eraser's retryable failure). The
 * retry pause is skipped by moving `next_attempt_at` into the past in SQL.
 */
const DB_NAME = 'app_e2e_users_deletion_worker';
const DOMAIN = 'users-deletion-worker.e2e.test';
const PASSWORD = 'secret12';
const TOMBSTONE = /^deleted\.[0-9a-f]{32}@example\.invalid$/;

/** The real local adapter, with a switch for what `delete()` answers. */
class SwitchableStorage implements StorageAdapter {
  /** `null`: the real delete. Otherwise this result, without deleting. */
  deleteAnswer: StorageDeleteResult['status'] | null = null;

  constructor(private readonly inner: LocalStorageAdapter) {}

  read(key: string): Promise<StorageReadResult> {
    return this.inner.read(key);
  }

  write(key: string, data: Buffer): Promise<StorageWriteResult> {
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

interface JobRow {
  id: string;
  status: string;
  attempts: number;
  tombstone_email: string;
  lease_until: Date | null;
  next_attempt_at: Date | null;
  last_error_code: string | null;
  finished_at: Date | null;
}

interface UserRow {
  email: string;
  status: string;
  display_name: string | null;
  photo_key: string | null;
  password_hash: string | null;
}

describe('Users deletion worker (e2e)', () => {
  let app: NestFastifyApplication;
  let mail: FakeMailService;
  let db: DataSource;
  let storageDir: string;
  /** Copies of saved results waiting for the save worker (2.4). */
  let pendingDir: string;
  let storage: SwitchableStorage;
  let worker: DeletionWorker;

  let adminId: string;
  /** Inserted before the bootstrap: the `user` role. */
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
    storageDir = mkdtempSync(join(tmpdir(), 'users-deletion-e2e-'));
    pendingDir = mkdtempSync(join(tmpdir(), 'users-deletion-pending-e2e-'));
    storage = new SwitchableStorage(new LocalStorageAdapter(storageDir));
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    for (let i = 0; i < 8; i += 1) {
      targets.push(await insertUser());
    }

    ({ app, mail } = await createTestApp(
      {
        POSTGRES_DB: DB_NAME,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
        REGISTRATION_EMAIL_CONFIRMATION_ENABLED: 'false',
        LOGIN_EMAIL_CONFIRMATION_ENABLED: 'false',
        DELETION_CONFIRMATION_METHOD: 'otp',
        STORAGE_DRIVER: 'local',
        STORAGE_LOCAL_DIR: storageDir,
        TRANSFORMATION_SAVE_PENDING_DIR: pendingDir,
        THROTTLE_GLOBAL_LIMIT: '1000',
        THROTTLE_REGISTRATION_LIMIT: '1000',
        THROTTLE_LOGIN_LIMIT: '1000',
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
    worker = app.get(DeletionWorker);
  });

  afterEach(() => {
    storage.deleteAnswer = null;
    jest.restoreAllMocks();
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(storageDir, { recursive: true, force: true });
    rmSync(pendingDir, { recursive: true, force: true });
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;
  const newKey = () => randomBytes(16).toString('hex');

  const nextTarget = (): string => {
    const id = targets.shift();
    if (!id) throw new Error('Add more users in beforeAll');
    return id;
  };

  /** The `name=value` part of a `Set-Cookie` header, ready for `Cookie`. */
  const cookiePair = (res: request.Response, name: string): string => {
    const header = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
    const cookie = header.find((c) => c.startsWith(`${name}=`));
    if (!cookie) throw new Error(`no ${name} cookie`);
    return cookie.split(';')[0];
  };

  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const userRow = async (userId: string): Promise<UserRow> => {
    const rows: UserRow[] = await db.query(
      `SELECT email, status, display_name, photo_key, password_hash
       FROM users WHERE id = $1`,
      [userId],
    );
    return rows[0];
  };

  const jobRow = async (jobId: string): Promise<JobRow> => {
    const rows: JobRow[] = await db.query(
      `SELECT id, status, attempts, tombstone_email, lease_until,
              next_attempt_at, last_error_code, finished_at
       FROM deletion_jobs WHERE id = $1`,
      [jobId],
    );
    return rows[0];
  };

  /** Puts a photo object in storage and its key and a name on the user. */
  const givePhoto = async (userId: string): Promise<string> => {
    const key = `users/${userId}/photo-${randomUUID()}.webp`;
    expect((await storage.write(key, Buffer.from('photo'))).status).toBe(
      'written',
    );
    // The same path the checks below expect to disappear.
    expect(existsSync(join(storageDir, key))).toBe(true);
    await db.query(
      `UPDATE users SET photo_key = $2, display_name = 'Someone' WHERE id = $1`,
      [userId, key],
    );
    return key;
  };

  /** Skips the retry pause: the job is due now. */
  const makeDue = (jobId: string) =>
    db.query(
      `UPDATE deletion_jobs SET next_attempt_at = now() - interval '1 second'
       WHERE id = $1`,
      [jobId],
    );

  /**
   * Makes a queued job look like one a worker claimed and then crashed on:
   * `running`, one attempt used, the lease ending at `leaseUntil` (SQL).
   */
  const makeRunning = (jobId: string, leaseUntil: string) =>
    db.query(
      `UPDATE deletion_jobs
       SET status = 'running', attempts = 1, next_attempt_at = NULL,
           lease_until = ${leaseUntil}
       WHERE id = $1`,
      [jobId],
    );

  const adminDelete = (userId: string, key: string) =>
    http()
      .delete(`/users/${userId}`)
      .set('Cookie', cookieOf(adminId))
      .set('Idempotency-Key', key);

  const adminStatus = (userId: string) =>
    http()
      .get(`/users/${userId}/deletion-status`)
      .set('Cookie', cookieOf(adminId));

  const expectDeleted = async (userId: string, job: JobRow) => {
    expect(job.status).toBe('succeeded');
    expect(job.finished_at).not.toBeNull();
    expect(job.lease_until).toBeNull();
    expect(job.tombstone_email).toMatch(TOMBSTONE);
    expect(await userRow(userId)).toEqual({
      email: job.tombstone_email,
      status: 'deleted',
      display_name: null,
      photo_key: null,
      password_hash: null,
    });
  };

  // --- tests ----------------------------------------------------------------

  it('Self: accepted, the old access and refresh are 401, the worker anonymizes, the email is free again', async () => {
    const email = `self-${randomUUID()}@${DOMAIN}`;
    const registered = await http()
      .post('/auth/register')
      .send({ email, password: PASSWORD })
      .expect(201);
    const userId = (registered.body as { id: string }).id;
    const login = await http()
      .post('/auth/login')
      .send({ email, password: PASSWORD })
      .expect(204);
    const access = cookiePair(login, 'access_token');
    const refresh = cookiePair(login, 'refresh_token');
    const photoKey = await givePhoto(userId);

    const challenge = await http()
      .post(`/users/${userId}/deletion-challenge`)
      .set('Cookie', access)
      .expect(202);
    const { challengeId } = challenge.body as { challengeId: string };
    const jobId = newKey();
    await http()
      .post(`/users/${userId}/deletion-confirm`)
      .set('Cookie', access)
      .set('Idempotency-Key', jobId)
      .send({ challengeId, code: mail.lastSecret(email) })
      .expect(202);

    // The session ended with the acceptance, before any worker run.
    expectError(
      await http().get(`/users/${userId}`).set('Cookie', access),
      401,
      'invalid_session',
    );
    expectError(
      await http().post('/auth/refresh').set('Cookie', refresh),
      401,
      'invalid_session',
    );
    expectError(
      await http().post('/auth/login').send({ email, password: PASSWORD }),
      401,
      'invalid_credentials',
    );
    // The email is still taken while the user is `deleting`.
    await http()
      .post('/auth/register')
      .send({ email, password: PASSWORD })
      .expect(409);

    expect(await worker.runOnce()).toBe('succeeded');
    expect(await worker.runOnce()).toBe('idle');

    await expectDeleted(userId, await jobRow(jobId));
    expect(existsSync(join(storageDir, photoKey))).toBe(false);

    const status = await http()
      .get(`/users/${userId}/deletion-status`)
      .set('Deletion-Receipt', jobId)
      .expect(200);
    expect(status.body).toMatchObject({
      jobId,
      status: 'succeeded',
      finishedAt: expect.any(String) as string,
    });

    // The old email registers again as a new account.
    const again = await http()
      .post('/auth/register')
      .send({ email, password: PASSWORD })
      .expect(201);
    expect((again.body as { id: string }).id).not.toBe(userId);
  });

  describe('saved transformation results (2.4)', () => {
    const insertTransformation = (
      userId: string,
      storageStatus: string,
      key: string | null,
    ) =>
      db.query(
        `INSERT INTO transformations
           (user_id, type, source_format, target_format, status, input_size,
            output_size, duration_ms, created_at, completed_at,
            storage_status, stored_file_key, stored_file_until)
         VALUES ($1, 'file', 'csv', 'json', 'success', 1, 5, 1, now(), now(),
                 $2, $3, $4)`,
        [
          userId,
          storageStatus,
          key,
          storageStatus === 'available' ? new Date(Date.now() + 60_000) : null,
        ],
      );

    const givePending = async (userId: string): Promise<string> => {
      const key = generateSavedResultKey();
      const source = join(pendingDir, `source-${randomUUID()}`);
      writeFileSync(source, 'saved');
      await app.get(TransformationPendingArea).put(key, source);
      await insertTransformation(userId, 'pending', key);
      return key;
    };

    const countRows = async (userId: string): Promise<number> => {
      const rows: unknown[] = await db.query(
        `SELECT id FROM transformations WHERE user_id = $1`,
        [userId],
      );
      return rows.length;
    };

    it('storage down: the rows stay; then objects, waiting copies and rows are gone', async () => {
      const userId = nextTarget();
      const storedKey = generateSavedResultKey();
      await storage.write(storedKey, Buffer.from('saved'));
      await insertTransformation(userId, 'available', storedKey);
      const pendingKey = await givePending(userId);
      await insertTransformation(userId, 'not_requested', null);
      const jobId = newKey();
      await adminDelete(userId, jobId).expect(202);

      storage.deleteAnswer = 'unavailable';
      expect(await worker.runOnce()).toBe('retry');
      expect((await jobRow(jobId)).last_error_code).toBe('storage_unavailable');
      expect(await countRows(userId)).toBe(3);
      expect(existsSync(join(storageDir, storedKey))).toBe(true);

      storage.deleteAnswer = null;
      await makeDue(jobId);
      expect(await worker.runOnce()).toBe('succeeded');
      expect(await countRows(userId)).toBe(0);
      expect(existsSync(join(storageDir, storedKey))).toBe(false);
      expect(existsSync(join(pendingDir, pendingKey))).toBe(false);
    });

    it('a transformation still running when its user is deleted: 401, no row, no copy', async () => {
      const userId = nextTarget();
      const area = app.get(TransformationPendingArea);
      const put = area.put.bind(area) as TransformationPendingArea['put'];
      // The whole deletion happens between the guard and the history write.
      jest.spyOn(area, 'put').mockImplementationOnce(async (key, source) => {
        await adminDelete(userId, newKey()).expect(202);
        expect(await worker.runOnce()).toBe('succeeded');
        await put(key, source);
      });
      const copiesBefore = readdirSync(join(pendingDir, 'transformations'));

      const res = await http()
        .post('/api/convert')
        .set('Cookie', cookieOf(userId))
        .field('targetFormat', 'json')
        .field('save', 'true')
        .attach('file', Buffer.from('a,b\n1,2\n'), {
          filename: 'data.csv',
          contentType: 'text/csv',
        });

      expectError(res, 401, 'invalid_session');
      expect((await userRow(userId)).status).toBe('deleted');
      expect(await countRows(userId)).toBe(0);
      expect(readdirSync(join(pendingDir, 'transformations'))).toEqual(
        copiesBefore,
      );
    });

    it('a save that finishes during the deletion leaves no object behind', async () => {
      const userId = nextTarget();
      const key = await givePending(userId);
      await adminDelete(userId, newKey()).expect(202);

      // The save worker writes the object and records it right after the
      // eraser found nothing under the key.
      const remove = jest
        .spyOn(storage, 'delete')
        .mockImplementationOnce(async () => {
          await storage.write(key, Buffer.from('saved'));
          await db.query(
            `UPDATE transformations
             SET storage_status = 'available',
                 stored_file_until = now() + interval '1 day'
             WHERE stored_file_key = $1`,
            [key],
          );
          return { status: 'not_found' };
        });

      expect(await worker.runOnce()).toBe('succeeded');
      expect(remove).toHaveBeenCalledTimes(2);
      expect(await countRows(userId)).toBe(0);
      expect(existsSync(join(storageDir, key))).toBe(false);
    });
  });

  it('a retryable eraser failure: queued again after a pause, then succeeds', async () => {
    const userId = nextTarget();
    const photoKey = await givePhoto(userId);
    const jobId = newKey();
    await adminDelete(userId, jobId).expect(202);

    storage.deleteAnswer = 'unavailable';
    expect(await worker.runOnce()).toBe('retry');

    const queued = await jobRow(jobId);
    expect(queued).toMatchObject({
      status: 'queued',
      attempts: 1,
      lease_until: null,
      last_error_code: 'storage_unavailable',
      finished_at: null,
    });
    expect(queued.next_attempt_at!.getTime()).toBeGreaterThan(Date.now());
    expect((await userRow(userId)).status).toBe('deleting');
    // Not due yet: the pause holds it back.
    expect(await worker.runOnce()).toBe('idle');

    storage.deleteAnswer = null;
    await makeDue(jobId);
    expect(await worker.runOnce()).toBe('succeeded');

    const done = await jobRow(jobId);
    expect(done.attempts).toBe(2);
    await expectDeleted(userId, done);
    expect(existsSync(join(storageDir, photoKey))).toBe(false);
  });

  it('5 failed runs: failed, the user stays deleting; the admin retry queues the same job again', async () => {
    const userId = nextTarget();
    await givePhoto(userId);
    const jobId = newKey();
    await adminDelete(userId, jobId).expect(202);

    storage.deleteAnswer = 'unavailable';
    for (let run = 1; run <= 4; run += 1) {
      expect(await worker.runOnce()).toBe('retry');
      await makeDue(jobId);
    }
    expect(await worker.runOnce()).toBe('failed');

    const failed = await jobRow(jobId);
    expect(failed).toMatchObject({
      status: 'failed',
      attempts: 5,
      lease_until: null,
      next_attempt_at: null,
      last_error_code: 'storage_unavailable',
      finished_at: null,
    });
    expect((await userRow(userId)).status).toBe('deleting');
    expect((await adminStatus(userId).expect(200)).body).toMatchObject({
      jobId,
      status: 'failed',
      finishedAt: null,
    });
    // A `failed` job is never claimed again on its own.
    await makeDue(jobId);
    expect(await worker.runOnce()).toBe('idle');

    // The admin retry, even with a new key: the same job, queued again.
    storage.deleteAnswer = null;
    const retry = await adminDelete(userId, newKey()).expect(202);
    expect(retry.body).toEqual({
      jobId,
      status: 'queued',
      statusUrl: `/users/${userId}/deletion-status`,
    });
    expect(await jobRow(jobId)).toMatchObject({
      status: 'queued',
      attempts: 0,
      lease_until: null,
      last_error_code: null,
      finished_at: null,
      tombstone_email: failed.tombstone_email,
    });

    expect(await worker.runOnce()).toBe('succeeded');
    const done = await jobRow(jobId);
    expect(done.tombstone_email).toBe(failed.tombstone_email);
    await expectDeleted(userId, done);
  });

  it('a permanent eraser failure: failed after one run; the same key retries it', async () => {
    const userId = nextTarget();
    const jobId = newKey();
    await adminDelete(userId, jobId).expect(202);

    jest
      .spyOn(app.get(ProfilePhotoEraser), 'eraseUserData')
      .mockResolvedValueOnce({
        outcome: 'permanent_failure',
        code: 'storage_unavailable',
      });
    expect(await worker.runOnce()).toBe('failed');
    expect(await jobRow(jobId)).toMatchObject({
      status: 'failed',
      attempts: 1,
      last_error_code: 'storage_unavailable',
    });
    expect((await userRow(userId)).status).toBe('deleting');

    const retry = await adminDelete(userId, jobId).expect(202);
    expect(retry.body).toMatchObject({ jobId, status: 'queued' });
    expect(await worker.runOnce()).toBe('succeeded');
    await expectDeleted(userId, await jobRow(jobId));

    // A deleted user is still a 202 with the finished job, not a new one.
    const after = await adminDelete(userId, newKey()).expect(202);
    expect(after.body).toMatchObject({ jobId, status: 'succeeded' });
  });

  it('a running job whose lease expired (a crashed worker): claimed again and finished', async () => {
    const userId = nextTarget();
    const jobId = newKey();
    await adminDelete(userId, jobId).expect(202);
    await makeRunning(jobId, "now() - interval '1 second'");

    // Reads the job while the eraser runs, i.e. right after the claim. The
    // inner call is the spy's second one, so it runs the real eraser.
    const eraser = app.get(ProfilePhotoEraser);
    let claimed: JobRow | undefined;
    jest
      .spyOn(eraser, 'eraseUserData')
      .mockImplementationOnce(async (id: string) => {
        claimed = await jobRow(jobId);
        return eraser.eraseUserData(id);
      });

    const before = Date.now();
    expect(await worker.runOnce()).toBe('succeeded');

    expect(claimed).toMatchObject({ status: 'running', attempts: 2 });
    expect(claimed!.lease_until!.getTime()).toBeGreaterThan(before);
    const done = await jobRow(jobId);
    expect(done.attempts).toBe(2);
    await expectDeleted(userId, done);
  });

  it('a running job with a live lease is left alone', async () => {
    const userId = nextTarget();
    const jobId = newKey();
    await adminDelete(userId, jobId).expect(202);
    await makeRunning(jobId, "now() + interval '5 minutes'");
    const running = await jobRow(jobId);

    expect(await worker.runOnce()).toBe('idle');
    expect(await jobRow(jobId)).toEqual(running);
    expect((await userRow(userId)).status).toBe('deleting');

    // Clean up: once the lease ends, the job is claimed and finished.
    await makeRunning(jobId, "now() - interval '1 second'");
    expect(await worker.runOnce()).toBe('succeeded');
    await expectDeleted(userId, await jobRow(jobId));
  });
});
