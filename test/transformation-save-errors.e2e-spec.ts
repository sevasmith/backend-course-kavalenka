import { randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import sharp from 'sharp';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { LocalStorageAdapter } from '../src/core/storage/local-storage.adapter';
import { STORAGE_ADAPTER } from '../src/core/storage/storage.types';
import type {
  StorageReadResult,
  StorageWriteData,
  StorageWriteResult,
} from '../src/core/storage/storage.types';
import { TokenService } from '../src/modules/auth/token.service';
import type { TransformationHistoryPage } from '../src/modules/transformations/history/transformation-history-item';
import { generateSavedResultKey } from '../src/modules/transformations/saved-result-key';
import { TransformationSaveWorker } from '../src/modules/transformations/transformation-save.worker';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Saving a transformation result (2.4, plan tasks 12 and 16) in the real
 * app:
 * - the error mapping of the two download routes (§1.4);
 * - the life of a saved file over HTTP: `pending` in the history, the save
 *   worker, `available`, the download by Self and Admin, the deadline;
 * - `X-Save-Status` for every `save` value and for a failed copy;
 * - a waiting copy lost before the save worker ran: `pending` until the
 *   maximum age, then `error`;
 * - what a storage outage does to `POST /api/convert`: nothing.
 *
 * Covered elsewhere: the convert routes' own errors (a bad `save`, 401,
 * 403) by `text-transformations` and `image-transformations`, the deletion
 * of expired files by `transformation-history`, several instances by
 * `transformation-save-worker`.
 */
const DB_NAME = 'app_e2e_transformation_save_errors';
const RETENTION_DAYS = 90;
const PENDING_MAX_AGE_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Real local storage that can be `down` or never answer (`hanging`). */
class SwitchableStorage extends LocalStorageAdapter {
  mode: 'up' | 'down' | 'hanging' = 'up';
  /** Every read and write asked for, whatever the mode. */
  calls = 0;
  private release: (() => void)[] = [];

  override async read(key: string): Promise<StorageReadResult> {
    return (await this.answers()) ? super.read(key) : { status: 'unavailable' };
  }

  override async write(
    key: string,
    data: StorageWriteData,
  ): Promise<StorageWriteResult> {
    return (await this.answers())
      ? super.write(key, data)
      : { status: 'unavailable' };
  }

  /** Back to normal; a call that was hanging ends as `unavailable`. */
  recover(): void {
    this.mode = 'up';
    this.release.splice(0).forEach((resolve) => resolve());
  }

  private async answers(): Promise<boolean> {
    this.calls += 1;
    if (this.mode === 'hanging') {
      await new Promise<void>((resolve) => this.release.push(resolve));
      return false;
    }
    return this.mode === 'up';
  }
}

describe('Saved transformations (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let filesDir: string;
  let storage: SwitchableStorage;
  let worker: TransformationSaveWorker;

  /** Bootstrap admin: `download_any`. */
  let adminId: string;
  /** The `user` role: `convert` and `download`, no `download_any`. */
  let aliceId: string;
  let bobId: string;
  let blockedId: string;
  /** Inserted after the bootstrap: no role, no permission. */
  let noRoleId: string;

  let userCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    userCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', $2) RETURNING id`,
      [`user-${userCounter}@transformation-save.e2e.test`, status],
    );
    return rows[0].id;
  };

  /** A row in this state; its key, if any, has no object behind it. */
  const insertRow = async (
    userId: string,
    storageStatus: 'not_requested' | 'pending' | 'available',
  ): Promise<string> => {
    const rows: { id: string }[] = await db.query(
      `INSERT INTO transformations
         (user_id, type, source_format, target_format, status, input_size,
          output_size, duration_ms, created_at, completed_at,
          storage_status, stored_file_key, stored_file_until)
       VALUES ($1, 'file', 'csv', 'json', 'success', 1, 5, 1, now(), now(),
               $2, $3, $4)
       RETURNING id`,
      [
        userId,
        storageStatus,
        storageStatus === 'not_requested' ? null : generateSavedResultKey(),
        storageStatus === 'available' ? new Date(Date.now() + 60_000) : null,
      ],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    filesDir = mkdtempSync(join(tmpdir(), 'transformation-save-e2e-'));
    mkdirSync(join(filesDir, 'storage'));
    storage = new SwitchableStorage(join(filesDir, 'storage'));

    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser();
    aliceId = await insertUser();
    bobId = await insertUser();
    blockedId = await insertUser('blocked');

    ({ app } = await createTestApp(
      {
        POSTGRES_DB: DB_NAME,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
        STORAGE_DRIVER: 'local',
        STORAGE_LOCAL_DIR: join(filesDir, 'storage'),
        TRANSFORMATION_TMP_DIR: join(filesDir, 'tmp'),
        TRANSFORMATION_SAVE_PENDING_DIR: join(filesDir, 'pending'),
        // Set here so `.env` can't change it.
        TRANSFORMATION_SAVED_FILE_RETENTION_DAYS: String(RETENTION_DAYS),
        TRANSFORMATION_SAVE_PENDING_MAX_AGE_MS: String(PENDING_MAX_AGE_MS),
        THROTTLE_GLOBAL_LIMIT: '1000',
      },
      [],
      [{ token: STORAGE_ADAPTER, value: storage }],
    ));
    noRoleId = await insertUser();

    // The test runs the save worker itself.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }
    worker = app.get(TransformationSaveWorker);
  });

  afterEach(() => storage.recover());

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(filesDir, { recursive: true, force: true });
  });

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  const selfUrl = (itemId: string) =>
    `/api/transformations/history/${itemId}/download`;
  const adminUrl = (userId: string, itemId: string) =>
    `/admin/users/${userId}/transformations/history/${itemId}/download`;

  const get = (url: string, actorId?: string) =>
    actorId
      ? http().get(url).set('Cookie', cookieOf(actorId))
      : http().get(url);

  /** Alice converts a CSV to JSON; without `save` the field is not sent. */
  const convert = (save?: 'true' | 'false') =>
    http()
      .post('/api/convert')
      .set('Cookie', cookieOf(aliceId))
      .field({ targetFormat: 'json', ...(save && { save }) })
      .attach('file', Buffer.from('a,b\n1,2\n'), {
        filename: 'data.csv',
        contentType: 'text/csv',
      });

  /** The save state of Alice's item, as her history shows it. */
  const saveStateOf = async (itemId: string) => {
    const res = await get('/api/transformations/history', aliceId);
    expect(res.status).toBe(200);
    const item = (res.body as TransformationHistoryPage).items.find(
      ({ id }) => id === itemId,
    );
    return {
      storageStatus: item?.storageStatus,
      hasStoredFile: item?.hasStoredFile,
      fileExpiresAt: item?.fileExpiresAt,
    };
  };

  /** A JSON error, sent without any header of the file. */
  const expectError = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['content-disposition']).toBeUndefined();
  };

  describe.each([
    {
      route: 'Self',
      url: (itemId: string) => selfUrl(itemId),
      actor: () => aliceId,
      withoutRight: () => noRoleId,
    },
    {
      route: 'Admin',
      url: (itemId: string) => adminUrl(aliceId, itemId),
      actor: () => adminId,
      // Her own files, but `download` is not `download_any`.
      withoutRight: () => aliceId,
    },
  ])('$route download', ({ url, actor, withoutRight }) => {
    it('401, then 403, then 400 bad_request for an itemId that is not a UUID', async () => {
      expectError(await get(url('abc')), 401, 'invalid_session');
      expectError(
        await get(url('abc'), withoutRight()),
        403,
        'permission_denied',
      );
      expectError(await get(url('abc'), actor()), 400, 'bad_request');
    });

    it('401 invalid_session without a session and for a blocked user', async () => {
      const itemId = await insertRow(aliceId, 'available');

      expectError(await get(url(itemId)), 401, 'invalid_session');
      expectError(await get(url(itemId), blockedId), 401, 'invalid_session');
    });

    it('403 permission_denied, the same for an existing and a missing item', async () => {
      const itemId = await insertRow(aliceId, 'available');

      for (const id of [itemId, randomUUID()]) {
        expectError(
          await get(url(id), withoutRight()),
          403,
          'permission_denied',
        );
      }
    });

    it("404 not_found for a missing, another user's and an unsaved item", async () => {
      for (const id of [
        randomUUID(),
        await insertRow(bobId, 'available'),
        await insertRow(aliceId, 'not_requested'),
      ]) {
        expectError(await get(url(id), actor()), 404, 'not_found');
      }
    });

    it('409 file_not_ready while pending', async () => {
      const itemId = await insertRow(aliceId, 'pending');

      expectError(await get(url(itemId), actor()), 409, 'file_not_ready');
    });

    it('503 service_unavailable when the object is missing or storage is down', async () => {
      const itemId = await insertRow(aliceId, 'available');
      expectError(await get(url(itemId), actor()), 503, 'service_unavailable');

      storage.mode = 'down';
      expectError(await get(url(itemId), actor()), 503, 'service_unavailable');
    });

    it('503 service_unavailable when the history cannot be read', async () => {
      const itemId = await insertRow(aliceId, 'available');
      await db.query(
        `ALTER TABLE transformations RENAME TO transformations_away`,
      );
      try {
        expectError(
          await get(url(itemId), actor()),
          503,
          'service_unavailable',
        );
      } finally {
        await db.query(
          `ALTER TABLE transformations_away RENAME TO transformations`,
        );
      }
    });
  });

  describe('Admin download, the target user', () => {
    it('401, then 403, then 400 bad_request for a userId in a wrong format', async () => {
      const url = adminUrl('a b', randomUUID());

      expectError(await get(url), 401, 'invalid_session');
      expectError(await get(url, aliceId), 403, 'permission_denied');
      expectError(await get(url, adminId), 400, 'bad_request');
    });

    it('404 not_found for a missing user, but 403 without download_any', async () => {
      const url = adminUrl(randomUUID(), randomUUID());

      expectError(await get(url, adminId), 404, 'not_found');
      expectError(await get(url, aliceId), 403, 'permission_denied');
    });
  });

  describe('the life of a saved file', () => {
    beforeEach(async () => {
      await db.query('DELETE FROM transformations');
    });

    /** Alice converts a PNG to JPEG: a result that is not text. */
    const convertImage = async () =>
      http()
        .post('/api/images/convert')
        .set('Cookie', cookieOf(aliceId))
        .field({ targetFormat: 'jpeg', save: 'true' })
        .attach(
          'file',
          await sharp({
            create: { width: 8, height: 8, channels: 3, background: '#ff0000' },
          })
            .png()
            .toBuffer(),
          { filename: 'picture.png', contentType: 'image/png' },
        )
        .responseType('blob');

    it.each([
      {
        route: 'POST /api/convert',
        save: async () => convert('true').responseType('blob'),
        contentType: 'application/json',
        filename: 'converted.json',
      },
      {
        route: 'POST /api/images/convert',
        save: convertImage,
        contentType: 'image/jpeg',
        filename: 'converted.jpeg',
      },
    ])(
      '$route: pending, available, then the same bytes for Self and Admin',
      async ({ save, contentType, filename }) => {
        const converted = await save();
        expect(converted.status).toBe(200);
        expect(converted.headers['x-save-status']).toBe('pending');
        const result = converted.body as Buffer;
        expect(result.length).toBeGreaterThan(0);
        const itemId = converted.headers['x-transformation-id'];

        expect(await saveStateOf(itemId)).toEqual({
          storageStatus: 'pending',
          hasStoredFile: false,
          fileExpiresAt: null,
        });

        expect(await worker.runOnce()).toEqual(['available']);

        const state = await saveStateOf(itemId);
        expect(state).toMatchObject({
          storageStatus: 'available',
          hasStoredFile: true,
        });
        const keptForMs = Date.parse(state.fileExpiresAt ?? '') - Date.now();
        // Within a minute of the retention period.
        expect(Math.abs(keptForMs - RETENTION_DAYS * DAY_MS)).toBeLessThan(
          60_000,
        );

        for (const [url, actorId] of [
          [selfUrl(itemId), aliceId],
          [adminUrl(aliceId, itemId), adminId],
        ]) {
          const res = await get(url, actorId).responseType('blob');
          expect(res.status).toBe(200);
          expect(res.headers).toMatchObject({
            'content-type': contentType,
            'content-disposition': `attachment; filename="${filename}"`,
            'x-content-type-options': 'nosniff',
            'content-length': String(result.length),
          });
          expect(result.equals(res.body as Buffer)).toBe(true);
        }
      },
    );

    it('404 not_found after the deadline, even before the cleanup ran', async () => {
      const itemId = (await convert('true')).headers['x-transformation-id'];
      expect(await worker.runOnce()).toEqual(['available']);
      expect((await get(selfUrl(itemId), aliceId)).status).toBe(200);

      const [[{ key }]] = await db.query<[{ key: string }[], number]>(
        `UPDATE transformations
         SET stored_file_until = now() - interval '1 second'
         WHERE id = $1 RETURNING stored_file_key AS "key"`,
        [itemId],
      );

      for (const res of [
        await get(selfUrl(itemId), aliceId),
        await get(adminUrl(aliceId, itemId), adminId),
      ]) {
        expectError(res, 404, 'not_found');
      }
      // The deadline refused it, not a missing object.
      expect(existsSync(join(filesDir, 'storage', key))).toBe(true);
    });

    it('a failed copy: still 200 with the file, X-Save-Status error, nothing to download', async () => {
      const copies = join(filesDir, 'pending', 'transformations');
      renameSync(copies, `${copies}-away`);
      let converted: request.Response;
      try {
        converted = await convert('true');
      } finally {
        renameSync(`${copies}-away`, copies);
      }

      expect(converted.status).toBe(200);
      expect(converted.body).toEqual([{ a: '1', b: '2' }]);
      expect(converted.headers['x-save-status']).toBe('error');

      const itemId = converted.headers['x-transformation-id'];
      expect(await saveStateOf(itemId)).toEqual({
        storageStatus: 'error',
        hasStoredFile: false,
        fileExpiresAt: null,
      });
      expect(await worker.runOnce()).toEqual([]);
      expectError(await get(selfUrl(itemId), aliceId), 404, 'not_found');
    });

    it('a copy lost before the save: pending until the maximum age, then error', async () => {
      const converted = await convert('true');
      expect(converted.headers['x-save-status']).toBe('pending');
      const itemId = converted.headers['x-transformation-id'];
      const [{ key }] = await db.query<{ key: string }[]>(
        `SELECT stored_file_key AS "key" FROM transformations WHERE id = $1`,
        [itemId],
      );
      // Without `force`: fails if the copy is not where the test expects it.
      rmSync(join(filesDir, 'pending', key));

      // Not an error yet: the copy may be on another instance's disk.
      expect(await worker.runOnce()).toEqual([]);
      expect(await saveStateOf(itemId)).toMatchObject({
        storageStatus: 'pending',
      });
      expectError(await get(selfUrl(itemId), aliceId), 409, 'file_not_ready');

      await db.query(
        `UPDATE transformations
         SET created_at = created_at - make_interval(secs => $2),
             completed_at = completed_at - make_interval(secs => $2)
         WHERE id = $1`,
        [itemId, PENDING_MAX_AGE_MS / 1000 + 1],
      );
      expect(await worker.runOnce()).toEqual(['error']);

      expect(await saveStateOf(itemId)).toEqual({
        storageStatus: 'error',
        hasStoredFile: false,
        fileExpiresAt: null,
      });
      expectError(await get(selfUrl(itemId), aliceId), 404, 'not_found');
      // The row forgets the key and the cleanup job takes it over: an
      // earlier try may have written the object without recording it.
      expect(
        await db.query(
          `SELECT stored_file_key, storage_error_code
           FROM transformations WHERE id = $1`,
          [itemId],
        ),
      ).toEqual([
        { stored_file_key: null, storage_error_code: 'save_timed_out' },
      ]);
      expect(
        await db.query(
          `SELECT status, reason FROM storage_cleanup_jobs
           WHERE object_key = $1`,
          [key],
        ),
      ).toEqual([{ status: 'queued', reason: 'orphan_upload' }]);
      // `error` is final: the next run does not take the row again.
      expect(await worker.runOnce()).toEqual([]);
    });
  });

  describe('POST /api/convert while storage does not answer', () => {
    beforeEach(async () => {
      await db.query('DELETE FROM transformations');
    });

    it.each([
      [undefined, 'not_requested'],
      ['false', 'not_requested'],
      ['true', 'pending'],
    ] as const)(
      'save=%s: 200 with the file, X-Save-Status %s, storage never called',
      async (save, saveStatus) => {
        storage.mode = 'hanging';
        const before = storage.calls;

        const res = await convert(save);

        expect(res.status).toBe(200);
        expect(res.body).toEqual([{ a: '1', b: '2' }]);
        expect(res.headers['x-save-status']).toBe(saveStatus);
        expect(storage.calls).toBe(before);
        expect(
          await saveStateOf(res.headers['x-transformation-id']),
        ).toMatchObject({ storageStatus: saveStatus, hasStoredFile: false });
      },
    );

    it('a save worker stuck on storage holds up neither save=true nor save=false', async () => {
      const first = await convert('true');
      storage.mode = 'hanging';
      const before = storage.calls;
      let finished = false;
      const run = worker.runOnce().finally(() => (finished = true));
      while (storage.calls === before) {
        await new Promise((resolve) => setTimeout(resolve, 5));
      }

      expect((await convert('true')).status).toBe(200);
      expect((await convert('false')).status).toBe(200);
      expect(finished).toBe(false);

      // The outage only keeps the row `pending`; the next run saves it.
      storage.recover();
      expect(await run).toEqual(['retry']);
      const url = selfUrl(first.headers['x-transformation-id']);
      expectError(await get(url, aliceId), 409, 'file_not_ready');

      expect(await worker.runOnce()).toEqual(['available', 'available']);
      const saved = await get(url, aliceId);
      expect(saved.status).toBe(200);
      expect(saved.body).toEqual([{ a: '1', b: '2' }]);
    });
  });
});
