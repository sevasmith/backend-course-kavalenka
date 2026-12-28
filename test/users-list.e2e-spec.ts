import { randomUUID } from 'node:crypto';

import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import type { UserProfileResponse } from '../src/modules/users/dto/user-profile.dto';
import {
  USER_LIST_CURSOR_TTL_MS,
  UserListCursorCodec,
} from '../src/modules/users/user-list-cursor';
import {
  normalizeUserListQuery,
  UserListQueryInput,
} from '../src/modules/users/user-list-query';
import { buildUserListSql } from '../src/modules/users/user-list-sql';
import { UserListService } from '../src/modules/users/user-list.service';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The user list (1.7) in the real app: `GET /admin/users` with the real
 * guards, throttler, cursor keys and database.
 *
 * Requests go through `app.inject` with an explicit `remoteAddress`: the
 * per-IP limit (120 a minute) is shared by the whole file, so the paging
 * tests rotate addresses and the 429 tests get addresses of their own.
 *
 * Each group of rows has its own email prefix (`tie-`, `sort-`, …) and the
 * tests search by it, so the groups don't see each other.
 */
const DB_NAME = 'app_e2e_users_list';
const DOMAIN = 'users-list.e2e.test';
const BASE_URL = 'https://api.example.test';

const STATUSES = ['pending', 'active', 'blocked', 'deleting', 'deleted'];

const PROFILE_FIELDS = [
  'createdAt',
  'displayName',
  'email',
  'id',
  'photoUrl',
  'status',
  'updatedAt',
];

interface ListBody {
  items: UserProfileResponse[];
  nextCursor: string | null;
}

interface ListResponse {
  status: number;
  body: ListBody & {
    statusCode?: number;
    code?: string;
    retryAfterSeconds?: number;
  };
}

type Query = Record<string, string | number>;

describe('Users list (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;

  /** Bootstrap admin: every `users` action, incl. `list`. */
  let adminId: string;
  /** `user` role: no `users@list`. */
  let bobId: string;
  /** Given the `admin` role after the bootstrap (own rate-limit counters). */
  let cursorActorId: string;

  const insertUser = async (
    localPart: string,
    status = 'active',
    createdAt?: string,
  ): Promise<string> => {
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status, created_at)
       VALUES ($1, $2, $3, COALESCE($4::timestamptz, now())) RETURNING id`,
      [
        `${localPart}@${DOMAIN}`,
        // A deleted user has no hash (CHK_users_deleted_state).
        status === 'deleted' ? null : 'not-a-real-hash',
        status,
        createdAt ?? null,
      ],
    );
    return rows[0].id;
  };

  const http = () => request(app.getHttpServer());
  const cookieOf = (userId: string) =>
    `access_token=${app.get(TokenService).signAccess(userId)}`;

  /** A new active user with the `admin` role (so `users@list`). */
  let listerCounter = 0;
  const newLister = async (): Promise<string> => {
    listerCounter += 1;
    const id = await insertUser(`lister-${listerCounter}`);
    const [role]: { id: string }[] = await db.query(
      `SELECT id FROM roles WHERE name = 'admin'`,
    );
    await http()
      .put(`/admin/rbac/users/${id}/roles`)
      .set('Cookie', cookieOf(adminId))
      .send({ roleIds: [role.id] })
      .expect(200);
    return id;
  };

  /** A new address for each request unless one is given. */
  let ipCounter = 0;
  const nextIp = () => {
    ipCounter += 1;
    return `198.51.${Math.floor(ipCounter / 250)}.${(ipCounter % 250) + 1}`;
  };

  const list = async (
    actorId: string | null,
    query: Query = {},
    ip = nextIp(),
  ): Promise<ListResponse> => {
    const res = await app.inject({
      method: 'GET',
      url: '/admin/users',
      query: Object.fromEntries(
        Object.entries(query).map(([k, v]) => [k, String(v)]),
      ),
      headers: actorId ? { cookie: cookieOf(actorId) } : {},
      remoteAddress: ip,
    });
    return { status: res.statusCode, body: res.json() };
  };

  const listOk = async (actorId: string, query: Query): Promise<ListBody> => {
    const res = await list(actorId, query);
    expect(res.status).toBe(200);
    return res.body;
  };

  const expectError = (res: ListResponse, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
  };

  /** Follows `nextCursor` to the end; returns the ids in page order. */
  const walk = async (
    actorId: string,
    query: Query,
  ): Promise<{ ids: string[]; pages: number }> => {
    const ids: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const page: ListBody = await listOk(actorId, {
        ...query,
        ...(cursor ? { cursor } : {}),
      });
      ids.push(...page.items.map((item) => item.id));
      cursor = page.nextCursor;
      pages += 1;
    } while (cursor && pages < 20);
    return { ids, pages };
  };

  const byId = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

  beforeAll(async () => {
    db = await createTestDatabase(DB_NAME);
    adminId = await insertUser('admin');
    bobId = await insertUser('bob');

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      PUBLIC_API_BASE_URL: BASE_URL,
      // The values from the theory, set here so `.env` can't change them.
      THROTTLE_USERS_LIST_TTL: '60000',
      THROTTLE_USERS_LIST_ACTOR_LIMIT: '60',
      THROTTLE_USERS_LIST_IP_LIMIT: '120',
      THROTTLE_GLOBAL_LIMIT: '1000',
    }));

    cursorActorId = await newLister();
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
  });

  // --- the page -------------------------------------------------------------

  describe('200 page', () => {
    it('returns { items, nextCursor } with safe profiles and no totalCount', async () => {
      const page = await listOk(adminId, {});

      expect(Object.keys(page).sort()).toEqual(['items', 'nextCursor']);
      expect(page.items.length).toBeGreaterThan(0);
      for (const item of page.items) {
        expect(Object.keys(item).sort()).toEqual(PROFILE_FIELDS);
      }
      expect(JSON.stringify(page)).not.toMatch(/password|hash|photo_?key/i);
    });

    it('returns an empty page when nothing matches', async () => {
      const page = await listOk(adminId, {
        searchBy: 'email',
        q: 'nobody-here',
      });

      expect(page).toEqual({ items: [], nextCursor: null });
    });

    it('returns an empty page for an id search that is not a UUID', async () => {
      const page = await listOk(adminId, { searchBy: 'id', q: 'not-a-uuid' });

      expect(page).toEqual({ items: [], nextCursor: null });
    });

    it('answers 400 bad_request for an unknown or repeated parameter', async () => {
      expectError(await list(adminId, { foo: 'bar' }), 400, 'bad_request');

      const repeated = await app.inject({
        method: 'GET',
        url: '/admin/users?limit=1&limit=2',
        headers: { cookie: cookieOf(adminId) },
        remoteAddress: nextIp(),
      });
      expect(repeated.statusCode).toBe(400);
    });
  });

  // --- keyset paging --------------------------------------------------------

  describe('identical createdAt values', () => {
    const SAME = '2020-01-01T00:00:00.123456Z';
    const tied: string[] = [];
    let laterId: string;

    beforeAll(async () => {
      for (let i = 0; i < 5; i += 1) {
        tied.push(await insertUser(`tie-${i}`, 'active', SAME));
      }
      // One microsecond later, in the same millisecond.
      laterId = await insertUser(
        'tie-later',
        'active',
        '2020-01-01T00:00:00.123457Z',
      );
    });

    it.each(['desc', 'asc'])(
      'pages through every user once (order %s)',
      async (order) => {
        const { ids, pages } = await walk(adminId, {
          searchBy: 'email',
          q: 'tie-',
          limit: 2,
          order,
        });

        const tiedSorted = [...tied].sort(byId);
        const expected =
          order === 'desc'
            ? [laterId, ...tiedSorted.reverse()]
            : [...tiedSorted, laterId];
        expect(ids).toEqual(expected);
        expect(pages).toBe(3);
      },
    );
  });

  describe('sorting', () => {
    // Two share a `createdAt`, so `sort=createdAt` needs the id tie-breaker.
    const rows: { id: string; createdAt: string }[] = [];

    beforeAll(async () => {
      for (const [i, createdAt] of [
        '2021-03-01T10:00:00.000001Z',
        '2021-01-01T10:00:00.000000Z',
        '2021-02-01T10:00:00.000000Z',
        '2021-02-01T10:00:00.000000Z',
      ].entries()) {
        rows.push({
          id: await insertUser(`sort-${i}`, 'active', createdAt),
          createdAt,
        });
      }
    });

    const expectedOrder = (sort: string, order: string): string[] => {
      const sorted = [...rows].sort((a, b) =>
        sort === 'createdAt'
          ? a.createdAt.localeCompare(b.createdAt) || byId(a.id, b.id)
          : byId(a.id, b.id),
      );
      const ids = sorted.map((row) => row.id);
      return order === 'desc' ? ids.reverse() : ids;
    };

    it.each([
      ['createdAt', 'desc'],
      ['createdAt', 'asc'],
      ['id', 'desc'],
      ['id', 'asc'],
    ])('sort=%s order=%s, across pages', async (sort, order) => {
      const { ids, pages } = await walk(adminId, {
        searchBy: 'email',
        q: 'sort-',
        limit: 3,
        sort,
        order,
      });

      expect(ids).toEqual(expectedOrder(sort, order));
      expect(pages).toBe(2);
    });

    it('defaults to sort=createdAt order=desc', async () => {
      const page = await listOk(adminId, { searchBy: 'email', q: 'sort-' });

      expect(page.items.map((item) => item.id)).toEqual(
        expectedOrder('createdAt', 'desc'),
      );
    });
  });

  // --- search and filter ----------------------------------------------------

  describe('search', () => {
    let zoeId: string;
    let otherId: string;

    beforeAll(async () => {
      zoeId = await insertUser('search-zoe');
      otherId = await insertUser('search-other');
      await db.query(`UPDATE users SET display_name = $1 WHERE id = $2`, [
        'Zoë Listwalker',
        zoeId,
      ]);
      await db.query(`UPDATE users SET display_name = $1 WHERE id = $2`, [
        'Max Zoëson',
        otherId,
      ]);
    });

    it('by id: exactly that user', async () => {
      const page = await listOk(adminId, { searchBy: 'id', q: zoeId });

      expect(page.items.map((item) => item.id)).toEqual([zoeId]);
      expect(page.nextCursor).toBeNull();
    });

    it('by id: a UUID nobody has gives an empty page', async () => {
      const page = await listOk(adminId, { searchBy: 'id', q: randomUUID() });

      expect(page.items).toEqual([]);
    });

    it('by email: a case-insensitive prefix', async () => {
      const page = await listOk(adminId, { searchBy: 'email', q: 'SEARCH-Z' });

      expect(page.items.map((item) => item.id)).toEqual([zoeId]);
    });

    it('by email: % and _ match only themselves', async () => {
      const percent = await listOk(adminId, { searchBy: 'email', q: 'sea%' });
      const underscore = await listOk(adminId, {
        searchBy: 'email',
        q: 'searc_',
      });

      expect(percent.items).toEqual([]);
      expect(underscore.items).toEqual([]);
    });

    it('by displayName: a case-insensitive prefix, not a substring', async () => {
      const prefix = await listOk(adminId, {
        searchBy: 'displayName',
        q: 'ZOË L',
      });
      const inner = await listOk(adminId, {
        searchBy: 'displayName',
        q: 'listwalker',
      });

      expect(prefix.items.map((item) => item.id)).toEqual([zoeId]);
      expect(prefix.items[0].displayName).toBe('Zoë Listwalker');
      expect(inner.items).toEqual([]);
    });

    it('answers 400 for searchBy without q', async () => {
      expectError(
        await list(adminId, { searchBy: 'email' }),
        400,
        'bad_request',
      );
    });
  });

  describe('search over email and displayName', () => {
    // Its own actor: these requests don't fit into the admin's 60 a minute.
    let actorId: string;
    const ids: Record<string, string> = {};
    const names: Record<string, string | null> = {
      'sub-alpha.wolf': null,
      'sub-beta': 'Olga WOLFson',
      'sub-gamma': 'Мария Волкова',
      'sub-delta': '100%_real\\name',
      'sub-epsilon': '100 real name',
    };

    beforeAll(async () => {
      actorId = await newLister();
      for (const [index, [email, name]] of Object.entries(names).entries()) {
        ids[email] = await insertUser(
          email,
          email === 'sub-beta' ? 'blocked' : 'active',
          `2022-01-0${index + 1}T00:00:00Z`,
        );
        await db.query(`UPDATE users SET display_name = $1 WHERE id = $2`, [
          name,
          ids[email],
        ]);
      }
    });

    const found = async (query: Query): Promise<string[]> => {
      const page = await listOk(actorId, { order: 'asc', ...query });
      return page.items.map(
        (item) => Object.keys(ids).find((key) => ids[key] === item.id) ?? '?',
      );
    };

    it('finds a substring of either field, in any case, name null included', async () => {
      const both = ['sub-alpha.wolf', 'sub-beta'];

      expect(await found({ search: 'wolf' })).toEqual(both);
      expect(await found({ search: ' WoLF ' })).toEqual(both);
    });

    it('ignores the case of non-ASCII letters', async () => {
      expect(await found({ search: 'ВОЛК' })).toEqual(['sub-gamma']);
    });

    it.each(['0%_', 'l\\n', '%_r'])('takes %j literally', async (search) => {
      expect(await found({ search })).toEqual(['sub-delta']);
    });

    it.each(['1%name', '100_real', '%%%', '___'])(
      'gives %j no wildcard meaning',
      async (search) => {
        expect(await found({ search })).toEqual([]);
      },
    );

    it('combines with status and the period (AND)', async () => {
      expect(await found({ search: 'wolf', status: 'blocked' })).toEqual([
        'sub-beta',
      ]);
      expect(
        await found({ search: 'wolf', created_before: '2022-01-02T00:00:00Z' }),
      ).toEqual(['sub-alpha.wolf']);
      expect(
        await found({
          search: 'wolf',
          status: 'blocked',
          created_before: '2022-01-02T00:00:00Z',
        }),
      ).toEqual([]);
    });

    it.each([
      ['createdAt', 'desc'],
      ['createdAt', 'asc'],
      ['id', 'desc'],
      ['id', 'asc'],
    ])('pages with sort=%s order=%s', async (sort, order) => {
      const query = {
        search: 'sub-',
        created_after: '2022-01-02T00:00:00Z',
        sort,
        order,
      };
      const { ids: walked, pages } = await walk(actorId, {
        ...query,
        limit: 3,
      });
      const whole = await listOk(actorId, query);

      expect(walked).toEqual(whole.items.map((item) => item.id));
      expect([...walked].sort()).toEqual(
        Object.keys(names)
          .slice(1)
          .map((email) => ids[email])
          .sort(),
      );
      expect(pages).toBe(2);
    });

    it.each<Query>([
      { searchBy: 'email', q: 'wolf' },
      { searchBy: 'email' },
      { q: 'wolf' },
    ])('answers 400 together with %j', async (other) => {
      expectError(
        await list(actorId, { search: 'wolf', ...other }),
        400,
        'bad_request',
      );
    });

    it('answers 400 for an empty, short or repeated search', async () => {
      expectError(await list(actorId, { search: '' }), 400, 'bad_request');
      expectError(await list(actorId, { search: 'ab' }), 400, 'bad_request');
      const repeated = await app.inject({
        method: 'GET',
        url: '/admin/users?search=wolf&search=wolf',
        headers: { cookie: cookieOf(actorId) },
        remoteAddress: nextIp(),
      });
      expect(repeated.statusCode).toBe(400);
    });

    it('finds a rare text through the trigram index', async () => {
      const { sql, params } = buildUserListSql(
        normalizeUserListQuery({ searchText: 'no-such-user' }),
        // After every row, as on a real first page.
        '2100-01-01T00:00:00Z',
        null,
      );

      // A handful of users Postgres would simply read all, so the plan is made
      // with 10 000, which are then rolled back.
      const runner = db.createQueryRunner();
      let plan: string;
      try {
        await runner.startTransaction();
        await runner.query(
          `INSERT INTO users (email, password_hash, display_name)
           SELECT 'bulk-' || i || '@${DOMAIN}', 'x', 'Bulk ' || md5(i::text)
           FROM generate_series(1, 10000) i`,
        );
        // New rows wait in the index's pending list, normally until a vacuum.
        await runner.query(
          `SELECT gin_clean_pending_list('users_list_search_trgm_idx')`,
        );
        await runner.query(`ANALYZE users`);
        const rows = (await runner.query(`EXPLAIN ${sql}`, params)) as {
          'QUERY PLAN': string;
        }[];
        plan = rows.map((row) => row['QUERY PLAN']).join('\n');
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }

      // Once for each side of the OR.
      expect(plan.match(/on users_list_search_trgm_idx/g)).toHaveLength(2);
    });
  });

  describe('created_after and created_before', () => {
    // One microsecond apart: a JS `Date` would see one moment.
    const times = [
      '2019-06-01T00:00:00.000000Z',
      '2019-06-01T00:00:00.000001Z',
      '2019-06-01T00:00:00.000002Z',
      '2019-07-01T00:00:00.000000Z',
    ];
    let actorId: string;
    const ids: string[] = [];

    beforeAll(async () => {
      actorId = await newLister();
      for (const [i, time] of times.entries()) {
        ids.push(await insertUser(`period-${i}`, 'active', time));
      }
    });

    it('includes the first bound and excludes the second', async () => {
      const page = await listOk(actorId, {
        created_after: times[1],
        created_before: times[2],
      });

      expect(page.items.map((item) => item.id)).toEqual([ids[1]]);
    });

    it('splits neighbouring periods with no gap and no overlap', async () => {
      const june = await walk(actorId, {
        created_after: '2019-06-01T00:00:00Z',
        created_before: '2019-07-01T00:00:00Z',
        order: 'asc',
        limit: 1,
      });
      const july = await walk(actorId, {
        created_after: '2019-07-01T00:00:00Z',
        created_before: '2019-08-01T00:00:00Z',
      });

      expect(june.ids).toEqual(ids.slice(0, 3));
      expect(july.ids).toEqual([ids[3]]);
    });

    it('works with only one bound and with searchBy + q', async () => {
      const before = await listOk(actorId, { created_before: times[1] });
      const after = await listOk(actorId, {
        created_after: times[2],
        searchBy: 'email',
        q: 'period-',
      });

      expect(before.items.map((item) => item.id)).toEqual([ids[0]]);
      expect(after.items.map((item) => item.id)).toEqual([ids[3], ids[2]]);
    });

    it.each([
      ['an impossible date', { created_after: '2019-02-30T00:00:00Z' }],
      ['an offset', { created_before: '2019-06-01T00:00:00+03:00' }],
      ['an empty value', { created_after: '' }],
      [
        'an inverted period',
        { created_after: times[3], created_before: times[0] },
      ],
      [
        'an empty period',
        { created_after: times[0], created_before: times[0] },
      ],
    ])('answers 400 for %s', async (_name, query) => {
      expectError(await list(actorId, query), 400, 'bad_request');
    });
  });

  describe('statuses', () => {
    const ids: Record<string, string> = {};

    beforeAll(async () => {
      for (const status of STATUSES) {
        ids[status] = await insertUser(`status-${status}`, status);
        // A deleted user cannot keep a photo (CHK_users_deleted_state).
        if (status !== 'deleted') {
          await db.query(`UPDATE users SET photo_key = $1 WHERE id = $2`, [
            `photos/${ids[status]}.webp`,
            ids[status],
          ]);
        }
      }
    });

    it('lists users in all five statuses, photoUrl only if servable', async () => {
      const page = await listOk(adminId, { searchBy: 'email', q: 'status-' });

      expect(page.items.map((item) => item.status).sort()).toEqual(
        [...STATUSES].sort(),
      );
      for (const item of page.items) {
        const servable = ['pending', 'active', 'blocked'].includes(item.status);
        expect(item.photoUrl).toBe(
          servable ? `${BASE_URL}/users/${item.id}/photo` : null,
        );
      }
    });

    it.each(STATUSES)('status=%s returns only that status', async (status) => {
      const filtered = await listOk(adminId, { status, limit: 100 });
      const searched = await listOk(adminId, {
        status,
        searchBy: 'email',
        q: 'status-',
      });

      expect(filtered.items.length).toBeGreaterThan(0);
      expect(new Set(filtered.items.map((item) => item.status))).toEqual(
        new Set([status]),
      );
      expect(searched.items.map((item) => item.id)).toEqual([ids[status]]);
    });

    it('answers 400 for an unknown status', async () => {
      expectError(await list(adminId, { status: 'gone' }), 400, 'bad_request');
    });
  });

  describe('snapshotAt', () => {
    it('hides users created after the first page, until a new traversal', async () => {
      const first = await insertUser('snap-1');
      const second = await insertUser('snap-2');
      const query = {
        searchBy: 'email',
        q: 'snap-',
        sort: 'createdAt',
        order: 'asc',
        limit: 1,
      };

      const page1 = await listOk(adminId, query);
      expect(page1.items.map((item) => item.id)).toEqual([first]);
      expect(page1.nextCursor).not.toBeNull();

      const third = await insertUser('snap-3');

      const page2 = await listOk(adminId, {
        ...query,
        cursor: page1.nextCursor as string,
      });
      expect(page2.items.map((item) => item.id)).toEqual([second]);
      expect(page2.nextCursor).toBeNull();

      const fresh = await walk(adminId, query);
      expect(fresh.ids).toEqual([first, second, third]);
    });
  });

  // --- cursor ---------------------------------------------------------------

  describe('400 invalid_cursor', () => {
    const query = { searchBy: 'email', q: 'tie-', limit: 2 };
    let cursor: string;

    beforeAll(async () => {
      const page = await listOk(cursorActorId, query);
      cursor = page.nextCursor as string;
    });

    it('accepts the genuine cursor', async () => {
      await listOk(cursorActorId, { ...query, cursor });
    });

    it('rejects a changed signature', async () => {
      const last = cursor.slice(-2, -1) === 'A' ? 'B' : 'A';
      const tampered = `${cursor.slice(0, -2)}${last}${cursor.slice(-1)}`;

      expectError(
        await list(cursorActorId, { ...query, cursor: tampered }),
        400,
        'invalid_cursor',
      );
    });

    it('rejects a changed payload with the old signature', async () => {
      const [payload, signature] = cursor.split('.');
      const fields = JSON.parse(
        Buffer.from(payload, 'base64url').toString('utf8'),
      ) as Record<string, unknown>;
      fields.snapshotAt = new Date().toISOString();
      const changed = Buffer.from(JSON.stringify(fields)).toString('base64url');

      expectError(
        await list(cursorActorId, {
          ...query,
          cursor: `${changed}.${signature}`,
        }),
        400,
        'invalid_cursor',
      );
    });

    it('rejects garbage', async () => {
      expectError(
        await list(cursorActorId, { ...query, cursor: 'not-a-cursor' }),
        400,
        'invalid_cursor',
      );
    });

    it.each([
      ['another q', { q: 'sort-' }],
      ['another limit', { limit: 3 }],
      ['another order', { order: 'asc' }],
      ['another sort', { sort: 'id' }],
      ['a status filter', { status: 'active' }],
    ])('rejects a cursor made for %s', async (_name, change) => {
      expectError(
        await list(cursorActorId, { ...query, ...change, cursor }),
        400,
        'invalid_cursor',
      );
    });

    describe('with the search text and the period', () => {
      const filters = {
        search: 'tie-',
        created_after: '2019-01-01T00:00:00Z',
        created_before: '2021-01-01T00:00:00Z',
        limit: 2,
      };
      let actorId: string;
      let filtered: string;

      beforeAll(async () => {
        actorId = await newLister();
        const page = await listOk(actorId, filters);
        filtered = page.nextCursor as string;
      });

      it('accepts the same filters, also written another way', async () => {
        await listOk(actorId, {
          ...filters,
          search: ' tie- ',
          created_after: '2019-01-01T00:00:00.000Z',
          cursor: filtered,
        });
      });

      it.each([
        ['search', 'tie-l'],
        ['created_after', '2019-01-01T00:00:00.000001Z'],
        ['created_before', '2021-01-01T00:00:00.000001Z'],
      ])('rejects another %s, and none', async (name, value) => {
        const without: Query = { ...filters, cursor: filtered };
        delete without[name];

        for (const query of [{ ...without, [name]: value }, without]) {
          expectError(await list(actorId, query), 400, 'invalid_cursor');
        }
      });
    });

    describe('signed by the app with a chosen issue time', () => {
      const input: UserListQueryInput = {
        searchBy: 'email',
        q: 'tie-',
        limit: 2,
      };

      const signedAt = async (issuedAt: Date): Promise<string> => {
        const [row]: { id: string }[] = await db.query(
          `SELECT id FROM users WHERE email = $1`,
          [`tie-0@${DOMAIN}`],
        );
        const codec = app.get(UserListCursorCodec);
        return codec.encode(
          normalizeUserListQuery(input),
          codec.startTraversal(new Date().toISOString(), issuedAt),
          {
            lastSortValue: '2020-01-01T00:00:00.123456Z',
            lastTieBreaker: row.id,
          },
        );
      };

      it('accepts it while fresh', async () => {
        await listOk(cursorActorId, {
          ...query,
          cursor: await signedAt(new Date()),
        });
      });

      it('rejects it once 15 minutes have passed', async () => {
        const expired = await signedAt(
          new Date(Date.now() - USER_LIST_CURSOR_TTL_MS - 1000),
        );

        expectError(
          await list(cursorActorId, { ...query, cursor: expired }),
          400,
          'invalid_cursor',
        );
      });
    });
  });

  // --- 401 / 403 ------------------------------------------------------------

  describe('401 invalid_session', () => {
    it('without a cookie', async () => {
      expectError(await list(null), 401, 'invalid_session');
    });

    it('for an actor with users@list who is no longer active', async () => {
      const blockedId = await newLister();
      await listOk(blockedId, { limit: 1 });
      await db.query(`UPDATE users SET status = 'blocked' WHERE id = $1`, [
        blockedId,
      ]);

      expectError(await list(blockedId, { limit: 1 }), 401, 'invalid_session');
    });
  });

  describe('403 permission_denied', () => {
    afterEach(() => jest.restoreAllMocks());

    it('without users@list, before the query is validated or read', async () => {
      const readPage = jest.spyOn(app.get(UserListService), 'readPage');

      expectError(await list(bobId), 403, 'permission_denied');
      // A query that would be a 400 is still a 403: the right comes first.
      expectError(
        await list(bobId, { foo: 'bar', limit: 0 }),
        403,
        'permission_denied',
      );
      expect(readPage).not.toHaveBeenCalled();
    });

    it('the same spy sees the read of an allowed actor', async () => {
      const readPage = jest.spyOn(app.get(UserListService), 'readPage');

      await listOk(adminId, { limit: 1 });

      expect(readPage).toHaveBeenCalledTimes(1);
    });
  });

  // --- 429 ------------------------------------------------------------------

  describe('429 rate_limit_exceeded', () => {
    const cheap = { searchBy: 'email', q: 'nobody-here', limit: 1 };

    const repeat = async (times: number, actorId: string, ip: string) => {
      for (let i = 0; i < times; i += 1) {
        const res = await list(actorId, cheap, ip);
        expect(res.status).toBe(200);
      }
    };

    it('allows 60 requests per actor a minute, then 429', async () => {
      const ip = '203.0.113.10';
      const actorId = await newLister();
      await repeat(60, actorId, ip);

      const res = await list(actorId, cheap, ip);

      expectError(res, 429, 'rate_limit_exceeded');
      expect(res.body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      // Another actor behind the same address is not affected.
      expect((await list(await newLister(), cheap, ip)).status).toBe(200);
    });

    it('allows 120 requests per IP a minute, then 429', async () => {
      const ip = '203.0.113.20';
      await repeat(60, await newLister(), ip);
      await repeat(60, await newLister(), ip);
      const third = await newLister();

      expectError(await list(third, cheap, ip), 429, 'rate_limit_exceeded');
      // The same actor from another address passes: it was the IP limit.
      expect((await list(third, cheap, '203.0.113.21')).status).toBe(200);
    });

    it('does not count 403 answers', async () => {
      const ip = '203.0.113.30';
      for (let i = 0; i < 121; i += 1) {
        expect((await list(bobId, cheap, ip)).status).toBe(403);
      }

      expect((await list(await newLister(), cheap, ip)).status).toBe(200);
    });
  });
});
