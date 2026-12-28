import { randomBytes, randomUUID } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { SchedulerRegistry } from '@nestjs/schedule';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { STORAGE_ADAPTER } from '../src/core/storage/storage.types';
import type { StorageAdapter } from '../src/core/storage/storage.types';
import { TokenService } from '../src/modules/auth/token.service';
import { TransformationHistoryRetentionWorker } from '../src/modules/transformations/history/transformation-history-retention.worker';
import { TransformationHistoryService } from '../src/modules/transformations/history/transformation-history.service';
import type { TransformationHistoryPage } from '../src/modules/transformations/history/transformation-history-item';
import { generateSavedResultKey } from '../src/modules/transformations/saved-result-key';
import { TransformationPendingArea } from '../src/modules/transformations/transformation-pending-area';
import { TransformationSavedFileRetentionWorker } from '../src/modules/transformations/transformation-saved-file-retention.worker';
import { UsersService } from '../src/modules/users/users.service';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * Viewing the transformation history (2.3, plan task 14) in the real app:
 * `GET /api/transformations/history` (Self) and
 * `GET /admin/users/{userId}/transformations/history` (Admin) with the real
 * guards, RBAC, throttler, cursor keys and database.
 *
 * History rows are inserted with SQL, so a test controls `created_at`
 * exactly: several rows with the same microsecond, rows older than the
 * retention period. Every expected order is computed from the seeded rows
 * the same way the API must sort them: `created_at DESC, id DESC`.
 *
 * The limit is 60 requests per actor a minute for both routes together,
 * and the counters live for the whole file, so the tests share the budget
 * of each actor: Alice (the main owner) and the bootstrap admin stay well
 * under 60, and the 429 test uses an actor of its own.
 *
 * The retention worker is run by the test (`runOnce`); its timers are
 * removed in `beforeAll`, so a scheduled run can't change rows under a
 * test. All rows outside the retention test are at most ~30 days old.
 */
const DB_NAME = 'app_e2e_transformation_history';
const DOMAIN = 'transformation-history.e2e.test';
const SELF_URL = '/api/transformations/history';
const adminUrl = (userId: string) =>
  `/admin/users/${userId}/transformations/history`;

const RETENTION_DAYS = 90;
const BATCH_SIZE = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

const ITEM_FIELDS = [
  'createdAt',
  'durationMs',
  'errorCode',
  'fileExpiresAt',
  'hasStoredFile',
  'id',
  'inputSize',
  'outputSize',
  'sourceFormat',
  'status',
  'storageStatus',
  'targetFormat',
  'type',
];

/** One seeded row, as the test knows it. `createdAt` has microseconds. */
interface Seed {
  id: string;
  type: 'file' | 'image';
  sourceFormat: string;
  targetFormat: string;
  status: 'success' | 'error';
  createdAt: string;
}

type SeedInput = Omit<Seed, 'id'>;

interface HistoryResponse {
  status: number;
  body: TransformationHistoryPage & {
    statusCode?: number;
    code?: string;
    message?: string | string[];
    retryAfterSeconds?: number;
  };
}

type Query = Record<string, string | number>;

/** A fixed second, so tied rows really share one `created_at`. */
const BASE_MS = Math.floor(Date.now() / 1000) * 1000;

/** `msAgo` before the base, as UTC with the given microsecond digits. */
const at = (msAgo: number, micro = '000'): string =>
  new Date(BASE_MS - msAgo).toISOString().replace('Z', `${micro}Z`);

/** Newest first, ties by id: the order of the API. */
const newestFirst = (a: Seed, b: Seed): number =>
  b.createdAt.localeCompare(a.createdAt) || (a.id < b.id ? 1 : -1);

describe('Transformation history (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  /** `storage/` and `pending/` of the saved results (2.4). */
  let filesDir: string;

  /** Bootstrap admin: every `transformations` action, `history_any` too. */
  let adminId: string;
  /** The `user` role (`transformations@history`), the main owner. */
  let aliceId: string;
  /** Another owner: her rows must never show up for Alice. */
  let carolId: string;
  /** The `user` role, no history at all. */
  let daveId: string;
  /** The `user` role: no `history_any`. */
  let erinId: string;
  /** The `user` role, for the snapshot test. */
  let ginaId: string;
  /** The `user` role, the owner of the rows the retention test deletes. */
  let hankId: string;
  /** The `user` role, one row in each save state (2.4). */
  let judyId: string;
  /** The `user` role, blocked later for the 401. */
  let ivyId: string;
  /** Inserted after the bootstrap: no role at all. */
  let noRoleId: string;

  const aliceRows: Seed[] = [];
  const carolRows: Seed[] = [];

  let userCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    userCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', $2) RETURNING id`,
      [`user-${userCounter}@${DOMAIN}`, status],
    );
    return rows[0].id;
  };

  /**
   * One history row. An error row has no `output_size` and a safe code
   * (`CHK_transformations_outcome`); `completed_at` is after `created_at`.
   */
  const insertRow = async (userId: string, seed: SeedInput): Promise<Seed> => {
    const failed = seed.status === 'error';
    const rows: { id: string }[] = await db.query(
      `INSERT INTO transformations
         (user_id, type, source_format, target_format, status, input_size,
          output_size, duration_ms, error_code, created_at, completed_at)
       VALUES ($1, $2, $3, $4, $5, 100, $6, 25, $7, $8::timestamptz,
               $8::timestamptz + interval '25 milliseconds')
       RETURNING id`,
      [
        userId,
        seed.type,
        seed.sourceFormat,
        seed.targetFormat,
        seed.status,
        failed ? null : 200,
        failed ? 'bad_request' : null,
        seed.createdAt,
      ],
    );
    return { ...seed, id: rows[0].id };
  };

  const csvToJson = (createdAt: string): SeedInput => ({
    type: 'file',
    sourceFormat: 'csv',
    targetFormat: 'json',
    status: 'success',
    createdAt,
  });

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  const get = async (
    url: string,
    actorId: string | null,
    query: Query = {},
  ): Promise<HistoryResponse> => {
    const res = await app.inject({
      method: 'GET',
      url,
      query: Object.fromEntries(
        Object.entries(query).map(([k, v]) => [k, String(v)]),
      ),
      headers: actorId ? { cookie: cookieOf(actorId) } : {},
    });
    return { status: res.statusCode, body: res.json() };
  };

  const self = (actorId: string | null, query: Query = {}) =>
    get(SELF_URL, actorId, query);
  const admin = (actorId: string, userId: string, query: Query = {}) =>
    get(adminUrl(userId), actorId, query);

  const ok = (res: HistoryResponse): TransformationHistoryPage => {
    expect(res.status).toBe(200);
    return res.body;
  };

  const expectError = (res: HistoryResponse, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  const idsOf = (page: TransformationHistoryPage) =>
    page.items.map((item) => item.id);

  /** Follows `nextCursor` to the end; returns the ids in page order. */
  const walk = async (
    read: (query: Query) => Promise<HistoryResponse>,
    query: Query,
  ): Promise<{ ids: string[]; pages: number }> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page = ok(await read({ ...query, ...(cursor ? { cursor } : {}) }));
      ids.push(...idsOf(page));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    return { ids, pages };
  };

  /** The ids the API must return for these rows, in its order. */
  const expectedIds = (
    rows: Seed[],
    keep: (row: Seed) => boolean = () => true,
  ) =>
    rows
      .filter(keep)
      .sort(newestFirst)
      .map((row) => row.id);

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    // Inserted before the bootstrap: everyone but the admin gets `user`.
    adminId = await insertUser();
    aliceId = await insertUser();
    carolId = await insertUser();
    daveId = await insertUser();
    erinId = await insertUser();
    ginaId = await insertUser();
    hankId = await insertUser();
    ivyId = await insertUser();
    judyId = await insertUser();

    // Alice: one row of each kind over ten days, and six rows within one
    // millisecond, five of them in the very same microsecond.
    const kinds: [number, Omit<SeedInput, 'createdAt'>][] = [
      [
        10,
        {
          type: 'file',
          sourceFormat: 'csv',
          targetFormat: 'json',
          status: 'success',
        },
      ],
      [
        20,
        {
          type: 'file',
          sourceFormat: 'json',
          targetFormat: 'csv',
          status: 'error',
        },
      ],
      [
        30,
        {
          type: 'image',
          sourceFormat: 'png',
          targetFormat: 'jpeg',
          status: 'success',
        },
      ],
      [
        40,
        {
          type: 'image',
          sourceFormat: 'svg',
          targetFormat: 'png',
          status: 'error',
        },
      ],
      [
        50,
        {
          type: 'file',
          sourceFormat: 'yaml',
          targetFormat: 'xml',
          status: 'success',
        },
      ],
    ];
    for (const [hoursAgo, kind] of kinds) {
      aliceRows.push(
        await insertRow(aliceId, {
          ...kind,
          createdAt: at(hoursAgo * HOUR_MS),
        }),
      );
    }
    const tied = at(5 * DAY_MS, '456');
    for (let i = 0; i < 5; i += 1) {
      aliceRows.push(await insertRow(aliceId, csvToJson(tied)));
    }
    aliceRows.push(await insertRow(aliceId, csvToJson(at(5 * DAY_MS, '457'))));

    // Carol: rows between Alice's and in Alice's tied microsecond.
    for (const createdAt of [at(15 * HOUR_MS), tied, at(25 * HOUR_MS)]) {
      carolRows.push(await insertRow(carolId, csvToJson(createdAt)));
    }

    filesDir = mkdtempSync(join(tmpdir(), 'transformation-history-e2e-'));
    mkdirSync(join(filesDir, 'storage'));

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      STORAGE_DRIVER: 'local',
      STORAGE_LOCAL_DIR: join(filesDir, 'storage'),
      TRANSFORMATION_SAVE_PENDING_DIR: join(filesDir, 'pending'),
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      // The values from the theory, set here so `.env` can't change them.
      THROTTLE_TRANSFORMATION_HISTORY_TTL: '60000',
      THROTTLE_TRANSFORMATION_HISTORY_LIMIT: '60',
      THROTTLE_GLOBAL_LIMIT: '1000',
      TRANSFORMATION_HISTORY_RETENTION_DAYS: String(RETENTION_DAYS),
      // Small, so a few old rows already need several batches.
      TRANSFORMATION_HISTORY_CLEANUP_BATCH_SIZE: String(BATCH_SIZE),
      // Keys of this file, so the test doesn't depend on `.env`.
      TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: 'h1',
      TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: JSON.stringify({
        h1: randomBytes(32).toString('base64url'),
      }),
    }));

    // The test runs the retention worker itself.
    const scheduler = app.get(SchedulerRegistry);
    for (const name of scheduler.getIntervals()) {
      scheduler.deleteInterval(name);
    }
    for (const name of scheduler.getTimeouts()) {
      scheduler.deleteTimeout(name);
    }

    noRoleId = await insertUser();
  });

  afterEach(() => jest.restoreAllMocks());

  afterAll(async () => {
    await app?.close();
    if (filesDir) rmSync(filesDir, { recursive: true, force: true });
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  // --- Self -----------------------------------------------------------------

  describe('Self page', () => {
    it('returns { items, nextCursor } with metadata only, newest first', async () => {
      const page = ok(await self(aliceId));

      expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor']);
      expect(idsOf(page)).toEqual(expectedIds(aliceRows));
      expect(page.nextCursor).toBeNull();
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(ITEM_FIELDS);
        expect(item).toMatchObject({
          storageStatus: 'not_requested',
          hasStoredFile: false,
          fileExpiresAt: null,
        });
      }
      expect(JSON.stringify(page)).not.toMatch(
        /userId|user_id|email|storage_?key|fileName|@/i,
      );
    });

    it('maps a success and an error row', async () => {
      const page = ok(await self(aliceId, { type: 'file', limit: 100 }));
      const byId = new Map(page.items.map((item) => [item.id, item]));
      const success = aliceRows[0];
      const failure = aliceRows[1];

      expect(byId.get(success.id)).toEqual({
        id: success.id,
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        status: 'success',
        inputSize: 100,
        outputSize: 200,
        durationMs: 25,
        errorCode: null,
        createdAt: new Date(success.createdAt).toISOString(),
        storageStatus: 'not_requested',
        hasStoredFile: false,
        fileExpiresAt: null,
      });
      expect(byId.get(failure.id)).toMatchObject({
        status: 'error',
        outputSize: null,
        errorCode: 'bad_request',
      });
    });

    it('shows the save state of each row, never the key or the error code', async () => {
      const until = '2027-03-01T09:00:00.000Z';
      const states: [string, string | null, string | null, string | null][] = [
        ['not_requested', null, null, null],
        ['pending', 'transformations/secret-pending', null, null],
        ['available', 'transformations/secret-available', until, null],
        ['error', null, null, 'copy_missing'],
      ];
      for (const [i, state] of states.entries()) {
        const { id } = await insertRow(judyId, csvToJson(at((i + 1) * 1000)));
        await db.query(
          `UPDATE transformations
           SET storage_status = $2, stored_file_key = $3,
               stored_file_until = $4, storage_error_code = $5
           WHERE id = $1`,
          [id, ...state],
        );
      }

      const forSelf = ok(await self(judyId));
      const forAdmin = ok(await admin(adminId, judyId));

      expect(
        forSelf.items.map((item) => [
          item.storageStatus,
          item.hasStoredFile,
          item.fileExpiresAt,
        ]),
      ).toEqual([
        ['not_requested', false, null],
        ['pending', false, null],
        ['available', true, until],
        ['error', false, null],
      ]);
      expect(forAdmin.items).toEqual(forSelf.items);
      expect(JSON.stringify([forSelf, forAdmin])).not.toMatch(
        /secret|copy_missing/,
      );
    });

    it('is 404 without the /api prefix, the download too', async () => {
      const responses = [
        await get('/transformations/history', aliceId),
        await get(`/transformations/history/${randomUUID()}/download`, aliceId),
      ];

      // The router's own 404, not `not_found` of an item.
      expect(responses.map(({ body }) => body.message)).toEqual([
        'Cannot GET /transformations/history',
        expect.stringMatching(/^Cannot GET /),
      ]);
      expect(responses.map(({ status }) => status)).toEqual([404, 404]);
    });

    it("never returns another user's rows", async () => {
      const { ids } = await walk((q) => self(aliceId, q), { limit: 4 });

      expect(ids).toEqual(expectedIds(aliceRows));
      for (const row of carolRows) {
        expect(ids).not.toContain(row.id);
      }
    });

    it('rejects a userId in the query with 400', async () => {
      expectError(await self(aliceId, { userId: carolId }), 400, 'bad_request');
    });

    it('returns an empty page for a user without history', async () => {
      expect(ok(await self(daveId))).toEqual({ items: [], nextCursor: null });
    });

    it('returns an empty page when no row matches the filters', async () => {
      const page = ok(
        await self(aliceId, { createdAtTo: '2000-01-01T00:00:00Z' }),
      );

      expect(page).toEqual({ items: [], nextCursor: null });
    });
  });

  // --- keyset paging --------------------------------------------------------

  describe('identical createdAt values', () => {
    it.each([1, 2, 3])(
      'pages through every row once (limit %i)',
      async (limit) => {
        const { ids, pages } = await walk((q) => self(aliceId, q), {
          type: 'file',
          sourceFormat: 'csv',
          limit,
        });

        const expected = expectedIds(
          aliceRows,
          (row) => row.sourceFormat === 'csv',
        );
        // 1 csv row from the days before plus the 6 in one millisecond.
        expect(expected).toHaveLength(7);
        expect(ids).toEqual(expected);
        expect(pages).toBe(Math.ceil(expected.length / limit));
      },
    );
  });

  describe('continuation with nextCursor', () => {
    it('gives the next page, and the last page has nextCursor null', async () => {
      const first = ok(await self(aliceId, { limit: 10 }));
      expect(first.items).toHaveLength(10);
      expect(typeof first.nextCursor).toBe('string');

      const second = ok(
        await self(aliceId, { limit: 10, cursor: first.nextCursor as string }),
      );

      expect([...idsOf(first), ...idsOf(second)]).toEqual(
        expectedIds(aliceRows),
      );
      expect(second.nextCursor).toBeNull();
    });

    it('hides rows added after the first page, until a new first page', async () => {
      const older = await insertRow(ginaId, csvToJson(at(2 * HOUR_MS)));
      const newer = await insertRow(ginaId, csvToJson(at(HOUR_MS)));

      const page1 = ok(await self(ginaId, { limit: 1 }));
      expect(idsOf(page1)).toEqual([newer.id]);

      // `created_at` from the DB clock: after the snapshot of page 1.
      const [latest]: { id: string }[] = await db.query(
        `INSERT INTO transformations
           (user_id, type, source_format, target_format, status, input_size,
            output_size, duration_ms, created_at, completed_at)
         VALUES ($1, 'file', 'csv', 'json', 'success', 1, 1, 1, now(), now())
         RETURNING id`,
        [ginaId],
      );

      const page2 = ok(
        await self(ginaId, { limit: 1, cursor: page1.nextCursor as string }),
      );
      expect(idsOf(page2)).toEqual([older.id]);
      expect(page2.nextCursor).toBeNull();

      const fresh = await walk((q) => self(ginaId, q), { limit: 1 });
      expect(fresh.ids).toEqual([latest.id, newer.id, older.id]);
    });
  });

  describe('400 bad_request for a bad cursor', () => {
    const query = { type: 'file', limit: 2 };
    let cursor: string;

    beforeAll(async () => {
      cursor = ok(await self(aliceId, query)).nextCursor as string;
    });

    it.each<[string, Query]>([
      ['another limit', { limit: 3 }],
      ['another type', { type: 'image' }],
      ['an added status filter', { status: 'success' }],
      ['an added source format', { sourceFormat: 'csv' }],
      ['an added period', { createdAtFrom: '2000-01-01T00:00:00Z' }],
    ])('rejects the cursor with %s', async (_name, change) => {
      expectError(
        await self(aliceId, { ...query, ...change, cursor }),
        400,
        'bad_request',
      );
    });

    it('rejects the cursor without its filters', async () => {
      expectError(
        await self(aliceId, { limit: 2, cursor }),
        400,
        'bad_request',
      );
    });

    it('rejects a changed payload with the old signature', async () => {
      const [payload, signature] = cursor.split('.');
      const fields = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      fields.lastId = randomUUID();
      const changed = Buffer.from(JSON.stringify(fields)).toString('base64url');

      expectError(
        await self(aliceId, { ...query, cursor: `${changed}.${signature}` }),
        400,
        'bad_request',
      );
    });

    it('rejects garbage', async () => {
      expectError(
        await self(aliceId, { ...query, cursor: 'not-a-cursor' }),
        400,
        'bad_request',
      );
    });

    it('still accepts the genuine cursor with the same query', async () => {
      ok(await self(aliceId, { ...query, cursor }));
    });
  });

  // --- filters --------------------------------------------------------------

  describe('filters', () => {
    const imageRow = () => aliceRows[2];

    it.each<[string, Query, (row: Seed) => boolean]>([
      ['type=file', { type: 'file' }, (row) => row.type === 'file'],
      ['type=image', { type: 'image' }, (row) => row.type === 'image'],
      [
        'sourceFormat=svg',
        { sourceFormat: 'svg' },
        (row) => row.sourceFormat === 'svg',
      ],
      [
        'targetFormat=png',
        { targetFormat: 'png' },
        (row) => row.targetFormat === 'png',
      ],
      ['status=error', { status: 'error' }, (row) => row.status === 'error'],
      [
        'type=file&status=error',
        { type: 'file', status: 'error' },
        (row) => row.type === 'file' && row.status === 'error',
      ],
    ])('%s', async (_name, query, keep) => {
      const page = ok(await self(aliceId, { ...query, limit: 100 }));

      const expected = expectedIds(aliceRows, keep);
      expect(expected.length).toBeGreaterThan(0);
      expect(idsOf(page)).toEqual(expected);
    });

    it('createdAtFrom is inclusive', async () => {
      const from = imageRow().createdAt;
      const page = ok(await self(aliceId, { createdAtFrom: from, limit: 100 }));

      expect(idsOf(page)).toEqual(
        expectedIds(aliceRows, (row) => row.createdAt >= from),
      );
      expect(idsOf(page)).toContain(imageRow().id);
    });

    it('createdAtTo is exclusive', async () => {
      const to = imageRow().createdAt;
      const page = ok(await self(aliceId, { createdAtTo: to, limit: 100 }));

      expect(idsOf(page)).toEqual(
        expectedIds(aliceRows, (row) => row.createdAt < to),
      );
      expect(idsOf(page)).not.toContain(imageRow().id);
    });

    it('a period down to the microsecond', async () => {
      // Only the row one microsecond after the five tied ones.
      const later = aliceRows[aliceRows.length - 1];
      const page = ok(
        await self(aliceId, {
          createdAtFrom: later.createdAt,
          createdAtTo: at(5 * DAY_MS, '458'),
        }),
      );

      expect(idsOf(page)).toEqual([later.id]);
    });

    it.each<[string, Query]>([
      ['from after to', { createdAtFrom: at(0), createdAtTo: at(HOUR_MS) }],
      ['from equal to to', { createdAtFrom: at(0), createdAtTo: at(0) }],
      ['a date with an offset', { createdAtFrom: '2026-01-01T00:00:00+03:00' }],
      ['an unknown type', { type: 'video' }],
      ['an unknown status', { status: 'done' }],
      ['an unpublished format', { sourceFormat: 'docx' }],
      ['an image format with type=file', { type: 'file', sourceFormat: 'png' }],
      ['limit 0', { limit: 0 }],
      ['limit 101', { limit: 101 }],
      ['an unknown parameter', { foo: 'bar' }],
    ])('answers 400 bad_request for %s', async (_name, query) => {
      // Dave: the validation doesn't depend on the rows, and Alice's
      // budget of 60 requests is kept for the paging tests.
      expectError(await self(daveId, query), 400, 'bad_request');
    });

    it('answers 400 for a repeated parameter', async () => {
      const res = await app.inject({
        method: 'GET',
        url: `${SELF_URL}?type=file&type=image`,
        headers: { cookie: cookieOf(daveId) },
      });

      expect(res.statusCode).toBe(400);
    });
  });

  // --- Admin ----------------------------------------------------------------

  describe('Admin page', () => {
    it("returns the target's rows, paged the same way as Self", async () => {
      const { ids, pages } = await walk((q) => admin(adminId, aliceId, q), {
        limit: 4,
      });

      expect(ids).toEqual(expectedIds(aliceRows));
      expect(pages).toBe(3);
    });

    it("returns only the target's rows", async () => {
      const page = ok(await admin(adminId, carolId));

      expect(idsOf(page)).toEqual(expectedIds(carolRows));
    });

    it('applies the filters', async () => {
      const page = ok(await admin(adminId, aliceId, { type: 'image' }));

      expect(idsOf(page)).toEqual(
        expectedIds(aliceRows, (row) => row.type === 'image'),
      );
    });

    it('returns an empty page for a target without history', async () => {
      expect(ok(await admin(adminId, daveId))).toEqual({
        items: [],
        nextCursor: null,
      });
    });

    it('answers 404 not_found for a target that does not exist', async () => {
      expectError(await admin(adminId, randomUUID()), 404, 'not_found');
    });

    it('answers 404 for a userId in a valid format that is not a UUID', async () => {
      // As in 1.4: the format is wider than a UUID, so 404, not a 500.
      expectError(await admin(adminId, 'not-a-uuid'), 404, 'not_found');
    });

    it('answers a userId in a bad format with 401, then 403, then 400', async () => {
      const url = adminUrl('x'.repeat(129));

      expectError(await get(url, null), 401, 'invalid_session');
      expectError(await get(url, erinId), 403, 'permission_denied');
      expectError(await get(url, adminId), 400, 'bad_request');
    });
  });

  // --- 401 / 403 ------------------------------------------------------------

  describe('401 invalid_session', () => {
    it('without a cookie, on both routes', async () => {
      expectError(await self(null), 401, 'invalid_session');
      expectError(await get(adminUrl(aliceId), null), 401, 'invalid_session');
    });

    it('with a forged access token', async () => {
      const res = await app.inject({
        method: 'GET',
        url: SELF_URL,
        headers: { cookie: 'access_token=not.a.jwt' },
      });

      expect(res.statusCode).toBe(401);
    });

    it('for a user who is no longer active', async () => {
      ok(await self(ivyId));
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
        ivyId,
      ]);

      expectError(await self(ivyId), 401, 'invalid_session');
    });
  });

  describe('403 permission_denied', () => {
    it('Self without transformations@history, before the query or a read', async () => {
      const readPage = jest.spyOn(
        app.get(TransformationHistoryService),
        'readPage',
      );

      expectError(await self(noRoleId), 403, 'permission_denied');
      // A query that would be a 400 is still a 403: the right comes first.
      expectError(
        await self(noRoleId, { foo: 'bar', limit: 0 }),
        403,
        'permission_denied',
      );
      expect(readPage).not.toHaveBeenCalled();
    });

    it('Admin without history_any: the same 403 for any userId, before the lookup', async () => {
      const exists = jest.spyOn(app.get(UsersService), 'existsById');
      const readPage = jest.spyOn(
        app.get(TransformationHistoryService),
        'readPage',
      );

      expectError(await admin(erinId, aliceId), 403, 'permission_denied');
      expectError(await admin(erinId, randomUUID()), 403, 'permission_denied');
      // Not even her own history through the admin route.
      expectError(await admin(erinId, erinId), 403, 'permission_denied');
      expect(exists).not.toHaveBeenCalled();
      expect(readPage).not.toHaveBeenCalled();
    });

    it('the same spies see the lookup and read of an allowed admin', async () => {
      const exists = jest.spyOn(app.get(UsersService), 'existsById');
      const readPage = jest.spyOn(
        app.get(TransformationHistoryService),
        'readPage',
      );

      ok(await admin(adminId, daveId, { limit: 1 }));

      expect(exists).toHaveBeenCalledTimes(1);
      expect(readPage).toHaveBeenCalledTimes(1);
    });
  });

  // --- 429 ------------------------------------------------------------------

  describe('429 rate_limit_exceeded', () => {
    it('allows 60 requests per actor a minute across both routes, then 429', async () => {
      // A new admin: own counters, and the right for both routes.
      const actorId = await insertUser();
      const [role]: { id: string }[] = await db.query(
        `SELECT id FROM roles WHERE name = 'admin'`,
      );
      await http()
        .put(`/admin/rbac/users/${actorId}/roles`)
        .set('Cookie', cookieOf(adminId))
        .send({ roleIds: [role.id] })
        .expect(200);

      for (let i = 0; i < 30; i += 1) {
        ok(await self(actorId, { limit: 1 }));
        ok(await admin(actorId, daveId, { limit: 1 }));
      }

      const blocked = await self(actorId, { limit: 1 });
      expectError(blocked, 429, 'rate_limit_exceeded');
      expect(blocked.body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      // Another target doesn't give a new budget.
      expectError(
        await admin(actorId, carolId, { limit: 1 }),
        429,
        'rate_limit_exceeded',
      );
      // Another actor is not affected.
      ok(await self(daveId, { limit: 1 }));
    });
  });

  // --- retention ------------------------------------------------------------

  describe('retention', () => {
    const daysAgo = (days: number) => at(days * DAY_MS);

    it('deletes only rows older than the retention period, in batches', async () => {
      const old: Seed[] = [];
      for (const days of [RETENTION_DAYS + 1, 100, 200, 365, 1000]) {
        old.push(await insertRow(hankId, csvToJson(daysAgo(days))));
      }
      const kept = [
        await insertRow(hankId, csvToJson(daysAgo(RETENTION_DAYS - 1))),
        await insertRow(hankId, csvToJson(daysAgo(1))),
      ];
      const [{ count: othersBefore }]: { count: string }[] = await db.query(
        `SELECT count(*) FROM transformations WHERE user_id <> $1`,
        [hankId],
      );

      const worker = app.get(TransformationHistoryRetentionWorker);
      const result = await worker.runOnce();

      // 5 old rows in batches of 2: 2 + 2 + 1, the short one is the last.
      expect(result).toEqual({ deleted: 5, batches: 3, stopped: false });
      const left: { id: string }[] = await db.query(
        `SELECT id FROM transformations WHERE user_id = $1`,
        [hankId],
      );
      expect(left.map((row) => row.id).sort()).toEqual(
        kept.map((row) => row.id).sort(),
      );
      const [{ count: othersAfter }]: { count: string }[] = await db.query(
        `SELECT count(*) FROM transformations WHERE user_id <> $1`,
        [hankId],
      );
      expect(othersAfter).toBe(othersBefore);

      // The history shows what is left.
      const page = ok(await admin(adminId, hankId));
      expect(idsOf(page)).toEqual(expectedIds(kept));

      // Nothing old is left, so the next run deletes nothing.
      expect(await worker.runOnce()).toEqual({
        deleted: 0,
        batches: 1,
        stopped: false,
      });
    });

    it('an expired saved file: the object and a leftover waiting copy are deleted, the row stays', async () => {
      const save = async (until: string) => {
        const { id } = await insertRow(hankId, csvToJson(daysAgo(1)));
        const key = generateSavedResultKey();
        const source = join(filesDir, 'source');
        writeFileSync(source, 'saved');
        // As after a crash of the save worker: stored, the copy not deleted.
        await app.get(TransformationPendingArea).put(key, source);
        await app
          .get<StorageAdapter>(STORAGE_ADAPTER)
          .write(key, Buffer.from('saved'));
        await db.query(
          `UPDATE transformations
           SET storage_status = 'available', stored_file_key = $2,
               stored_file_until = now() + $3::interval
           WHERE id = $1`,
          [id, key, until],
        );
        return {
          id,
          files: [
            join(filesDir, 'storage', key),
            join(filesDir, 'pending', key),
          ],
        };
      };
      const expired = await save('-1 second');
      const fresh = await save('1 day');
      expect([...expired.files, ...fresh.files].every(existsSync)).toBe(true);

      expect(
        await app.get(TransformationSavedFileRetentionWorker).runOnce(),
      ).toEqual({ expired: 1, batches: 1, stopped: false });

      expect(expired.files.map((file) => existsSync(file))).toEqual([
        false,
        false,
      ]);
      expect(fresh.files.map((file) => existsSync(file))).toEqual([true, true]);
      const rows: unknown[] = await db.query(
        `SELECT storage_status, stored_file_key, stored_file_until,
                storage_error_code
         FROM transformations WHERE id = $1`,
        [expired.id],
      );
      expect(rows).toEqual([
        {
          storage_status: 'error',
          stored_file_key: null,
          stored_file_until: null,
          storage_error_code: 'expired',
        },
      ]);
    });
  });
});
