import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { LocalStorageAdapter } from '../src/core/storage/local-storage.adapter';
import { STORAGE_ADAPTER } from '../src/core/storage/storage.types';
import type {
  StorageReadResult,
  StorageWriteResult,
} from '../src/core/storage/storage.types';
import { TokenService } from '../src/modules/auth/token.service';
import { generateSavedResultKey } from '../src/modules/transformations/saved-result-key';
import { TransformationSaveWorker } from '../src/modules/transformations/transformation-save.worker';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The error mapping of the two download routes (2.4 §1.4, plan task 12) in
 * the real app, and what a storage outage does to `POST /convert`: nothing.
 *
 * The convert routes' own errors (a bad `save`, 401, 403) are covered by
 * `text-transformations` and `image-transformations`; the row states that
 * end in the same 404 (`error`, expired) by the download service's unit
 * tests.
 */
const DB_NAME = 'app_e2e_transformation_save_errors';

/** Real local storage that can be `down` or never answer (`hanging`). */
class SwitchableStorage extends LocalStorageAdapter {
  mode: 'up' | 'down' | 'hanging' = 'up';
  /** Every read and write asked for, whatever the mode. */
  calls = 0;
  private release: (() => void)[] = [];

  override async read(key: string): Promise<StorageReadResult> {
    return (await this.answers()) ? super.read(key) : { status: 'unavailable' };
  }

  override async write(key: string, data: Buffer): Promise<StorageWriteResult> {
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

describe('Saved transformation errors (e2e)', () => {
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
    `/transformations/history/${itemId}/download`;
  const adminUrl = (userId: string, itemId: string) =>
    `/admin/users/${userId}/transformations/history/${itemId}/download`;

  const get = (url: string, actorId?: string) =>
    actorId
      ? http().get(url).set('Cookie', cookieOf(actorId))
      : http().get(url);

  const convert = (save: 'true' | 'false') =>
    http()
      .post('/convert')
      .set('Cookie', cookieOf(aliceId))
      .field('targetFormat', 'json')
      .field('save', save)
      .attach('file', Buffer.from('a,b\n1,2\n'), {
        filename: 'data.csv',
        contentType: 'text/csv',
      });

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
    it('400 bad_request for an itemId that is not a UUID', async () => {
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
    it('400 bad_request for a userId in a wrong format', async () => {
      expectError(
        await get(adminUrl('a b', randomUUID()), adminId),
        400,
        'bad_request',
      );
    });

    it('404 not_found for a missing user, but 403 without download_any', async () => {
      const url = adminUrl(randomUUID(), randomUUID());

      expectError(await get(url, adminId), 404, 'not_found');
      expectError(await get(url, aliceId), 403, 'permission_denied');
    });
  });

  describe('POST /convert while storage does not answer', () => {
    beforeEach(async () => {
      await db.query('DELETE FROM transformations');
    });

    it.each([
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
