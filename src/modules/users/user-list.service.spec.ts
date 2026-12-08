import { BadRequestException } from '@nestjs/common';
import { QueryFailedError, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { User } from './user.entity';
import { UserListCursorKeys } from './user-list-cursor-keys';
import { UserStatus } from './user.types';
import { UserListCursor, UserListCursorCodec } from './user-list-cursor';
import { normalizeUserListQuery, UserListQueryInput } from './user-list-query';
import {
  SLOW_QUERY_THRESHOLD_MS,
  UserListService,
  UserListUnavailableError,
} from './user-list.service';
import { UsersListAuditLogger } from './users-list-audit';
import { SNAPSHOT_SQL } from './user-list-sql';

jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

const config = {
  get: (key: keyof Config) =>
    (
      ({
        PUBLIC_API_BASE_URL: 'https://api.example.test',
        USER_LIST_CURSOR_ACTIVE_KEY_ID: 'k1',
        USER_LIST_CURSOR_HMAC_KEYS: new Map([['k1', 'k'.repeat(32)]]),
      }) as Partial<Config>
    )[key],
} as unknown as ConfigService;

const SNAPSHOT = '2026-12-08T10:00:00.123456Z';
const ID = '6f1c2a4e-1111-4222-8333-944455556666';
const TRAVERSAL = {
  snapshotAt: SNAPSHOT,
  issuedAt: '2026-12-08T10:00:00.200Z',
  expiresAt: '2026-12-08T10:15:00.200Z',
};
const ROW = {
  id: ID,
  email: 'ann@example.com',
  displayName: 'Ann',
  photoKey: null,
  status: 'active',
  createdAt: new Date('2026-12-01T09:00:00.000Z'),
  updatedAt: new Date('2026-12-01T09:00:00.000Z'),
  createdAtExact: '2026-12-01T09:00:00.000001Z',
};

function pgError(code: string): QueryFailedError {
  const error = new QueryFailedError('SELECT ...', [], new Error('boom'));
  (error.driverError as unknown as { code: string }).code = code;
  return error;
}

describe('UserListService', () => {
  let query: jest.Mock<Promise<unknown[]>, [string, unknown[]?]>;
  let logError: jest.SpyInstance;
  let codec: { decode: jest.Mock; startTraversal: jest.Mock };
  let audit: { slowQuery: jest.Mock };
  let service: UserListService;

  const params = (
    input: UserListQueryInput = {},
    cursor: string | null = null,
  ) => ({
    cursor,
    query: normalizeUserListQuery(input),
  });

  /** The SQL texts sent to the database, in order. */
  const sentSql = (): string[] => query.mock.calls.map((call) => call[0]);

  beforeEach(() => {
    query = jest.fn((sql: string): Promise<unknown[]> => {
      if (sql.startsWith('SET LOCAL')) return Promise.resolve([]);
      if (sql === SNAPSHOT_SQL)
        return Promise.resolve([{ snapshotAt: SNAPSHOT }]);
      return Promise.resolve([ROW]);
    });
    codec = {
      decode: jest.fn(),
      startTraversal: jest.fn().mockReturnValue(TRAVERSAL),
    };
    audit = { slowQuery: jest.fn() };
    service = new UserListService(
      { query } as unknown as Repository<User>,
      codec as unknown as UserListCursorCodec,
      config,
      audit as unknown as UsersListAuditLogger,
    );
    logError = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);
  });

  it('first page: sets the timeout, takes the snapshot from the DB, then reads limit + 1', async () => {
    const result = await service.readRows(params({ limit: 5 }));

    expect(sentSql()[0]).toBe(`SET LOCAL statement_timeout = '2s'`);
    expect(sentSql()[1]).toBe(SNAPSHOT_SQL);
    expect(codec.startTraversal).toHaveBeenCalledWith(SNAPSHOT);
    expect(query.mock.calls[2][1]).toEqual([SNAPSHOT, 6]);
    expect(result).toEqual({
      query: normalizeUserListQuery({ limit: 5 }),
      traversal: TRAVERSAL,
      rows: [ROW],
    });
  });

  it('next page: keeps the cursor traversal and continues after its position', async () => {
    const cursor: UserListCursor = {
      ...TRAVERSAL,
      snapshotAt: '2026-12-08T09:00:00.000001Z',
      sort: 'createdAt',
      order: 'desc',
      lastSortValue: ROW.createdAtExact,
      lastTieBreaker: ID,
    };
    codec.decode.mockReturnValue(cursor);

    const result = await service.readRows(params({}, 'signed.cursor'));

    expect(codec.decode).toHaveBeenCalledWith(
      'signed.cursor',
      normalizeUserListQuery({}),
    );
    expect(sentSql()).not.toContain(SNAPSHOT_SQL);
    expect(codec.startTraversal).not.toHaveBeenCalled();
    expect(query.mock.calls[1][1]).toEqual([
      cursor.snapshotAt,
      ROW.createdAtExact,
      ID,
      21,
    ]);
    expect(result.traversal).toEqual({
      snapshotAt: cursor.snapshotAt,
      issuedAt: cursor.issuedAt,
      expiresAt: cursor.expiresAt,
    });
  });

  it('rejects a bad cursor with its 400 before touching the database', async () => {
    const invalid = new BadRequestException('invalid_cursor');
    codec.decode.mockImplementation(() => {
      throw invalid;
    });

    await expect(service.readRows(params({}, 'bad'))).rejects.toBe(invalid);
    expect(query).not.toHaveBeenCalled();
  });

  it('returns no rows for an id search that is not a UUID, without the page query', async () => {
    const result = await service.readRows(params({ searchBy: 'id', q: 'abc' }));

    expect(result.rows).toEqual([]);
    expect(sentSql()).toEqual([
      `SET LOCAL statement_timeout = '2s'`,
      SNAPSHOT_SQL,
    ]);
  });

  describe('slow query log', () => {
    afterEach(() => jest.restoreAllMocks());

    /** Makes the page query appear to take `ms`. */
    const queryTakes = (ms: number) =>
      jest
        .spyOn(Date, 'now')
        .mockReturnValueOnce(1_000)
        .mockReturnValueOnce(1_000 + ms);

    it('logs a read slower than the threshold, with its duration only', async () => {
      queryTakes(SLOW_QUERY_THRESHOLD_MS + 1);

      await service.readRows(params({ searchBy: 'email', q: 'ann' }));

      expect(audit.slowQuery).toHaveBeenCalledWith(
        SLOW_QUERY_THRESHOLD_MS + 1,
        SLOW_QUERY_THRESHOLD_MS,
      );
    });

    it('does not log a read at the threshold or faster', async () => {
      queryTakes(SLOW_QUERY_THRESHOLD_MS);

      await service.readRows(params());

      expect(audit.slowQuery).not.toHaveBeenCalled();
    });
  });

  it('maps a statement timeout to 503 query_timeout', async () => {
    query.mockImplementation((sql: string) =>
      sql.startsWith('SET LOCAL')
        ? Promise.resolve([])
        : Promise.reject(pgError('57014')),
    );

    const error = await service.readRows(params()).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(UserListUnavailableError);
    expect((error as UserListUnavailableError).reason).toBe('query_timeout');
    expect((error as UserListUnavailableError).getStatus()).toBe(503);
  });

  it('maps any other database error to 503 database, logging only its name', async () => {
    query.mockRejectedValue(new Error('connect ECONNREFUSED ann@example.com'));

    const error = await service.readRows(params()).catch((e: unknown) => e);

    expect((error as UserListUnavailableError).reason).toBe('database');
    expect(logError).toHaveBeenCalledWith(
      'User list read failed, reason=database: Error',
    );
  });
});

describe('UserListService.readPage', () => {
  const codec = new UserListCursorCodec(new UserListCursorKeys(config));
  let rows: Record<string, unknown>[];
  let service: UserListService;

  /** `count` rows in page order, the n-th with id `…000n` and its own time. */
  const makeRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      id: `6f1c2a4e-1111-4222-8333-${String(i + 1).padStart(12, '0')}`,
      email: `user${i + 1}@example.test`,
      displayName: null,
      photoKey: `photos/${i + 1}.webp`,
      status: UserStatus.ACTIVE,
      createdAt: new Date('2026-12-01T09:00:00.000Z'),
      updatedAt: new Date('2026-12-01T09:00:00.000Z'),
      createdAtExact: `2026-12-01T09:00:00.00000${i + 1}Z`,
    }));

  const params = (
    input: UserListQueryInput = {},
    cursor: string | null = null,
  ) => ({
    cursor,
    query: normalizeUserListQuery(input),
  });

  beforeEach(() => {
    rows = [];
    const query = jest.fn((sql: string): Promise<unknown[]> => {
      if (sql.startsWith('SET LOCAL')) return Promise.resolve([]);
      if (sql === SNAPSHOT_SQL)
        return Promise.resolve([{ snapshotAt: SNAPSHOT }]);
      return Promise.resolve(rows);
    });
    service = new UserListService(
      { query } as unknown as Repository<User>,
      codec,
      config,
      { slowQuery: jest.fn() } as unknown as UsersListAuditLogger,
    );
  });

  it('returns an empty page with no cursor', async () => {
    await expect(service.readPage(params())).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('returns exactly limit rows with no cursor when there is no extra row', async () => {
    rows = makeRows(3);

    const page = await service.readPage(params({ limit: 3 }));

    expect(page.items.map((item) => item.id)).toEqual(rows.map((r) => r.id));
    expect(page.nextCursor).toBeNull();
  });

  it('drops the extra row and points the cursor at the last returned one', async () => {
    rows = makeRows(4);

    const page = await service.readPage(params({ limit: 3 }));

    expect(page.items).toHaveLength(3);
    expect(page.items.map((item) => item.id)).not.toContain(rows[3].id);
    const decoded = codec.decode(
      page.nextCursor!,
      normalizeUserListQuery({ limit: 3 }),
    );
    expect(decoded).toMatchObject({
      snapshotAt: SNAPSHOT,
      lastSortValue: rows[2].createdAtExact,
      lastTieBreaker: rows[2].id,
    });
  });

  it('puts (id, createdAt) into the cursor for sort=id', async () => {
    rows = makeRows(2);
    const input = { limit: 1, sort: 'id', order: 'asc' } as const;

    const page = await service.readPage(params(input));

    expect(
      codec.decode(page.nextCursor!, normalizeUserListQuery(input)),
    ).toMatchObject({
      lastSortValue: rows[0].id,
      lastTieBreaker: rows[0].createdAtExact,
    });
  });

  it('keeps the first page traversal (snapshot and TTL) on the next pages', async () => {
    rows = makeRows(2);
    const query = normalizeUserListQuery({ limit: 1 });
    const first = await service.readPage(params({ limit: 1 }));
    const firstCursor = codec.decode(first.nextCursor!, query);

    rows = makeRows(2).slice(1).concat(makeRows(3).slice(2));
    const second = await service.readPage(
      params({ limit: 1 }, first.nextCursor),
    );
    const secondCursor = codec.decode(second.nextCursor!, query);

    expect(secondCursor.snapshotAt).toBe(firstCursor.snapshotAt);
    expect(secondCursor.issuedAt).toBe(firstCursor.issuedAt);
    expect(secondCursor.expiresAt).toBe(firstCursor.expiresAt);
    expect(secondCursor.lastTieBreaker).toBe(rows[0].id);
  });

  it('projects safe profiles: seven fields, photoUrl from the base URL, null when deleting', async () => {
    rows = makeRows(2);
    rows[1].status = UserStatus.DELETING;

    const { items } = await service.readPage(params());

    expect(Object.keys(items[0]).sort()).toEqual([
      'createdAt',
      'displayName',
      'email',
      'id',
      'photoUrl',
      'status',
      'updatedAt',
    ]);
    expect(items[0].photoUrl).toBe(
      `https://api.example.test/users/${rows[0].id as string}/photo`,
    );
    expect(items[1].photoUrl).toBeNull();
  });
});
