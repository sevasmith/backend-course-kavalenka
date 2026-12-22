import { BadRequestException } from '@nestjs/common';
import { QueryFailedError, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { Config } from '@/core/config/config.types';
import { Transformation } from '../transformation.entity';
import {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from '../transformation.types';
import {
  TransformationHistoryCursor,
  TransformationHistoryCursorCodec,
  TransformationHistoryCursorUnavailableError,
} from './transformation-history-cursor';
import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';
import {
  normalizeTransformationHistoryQuery,
  TransformationHistoryQueryInput,
} from './transformation-history-query';
import { HISTORY_SNAPSHOT_SQL } from './transformation-history-sql';
import {
  TransformationHistoryService,
  TransformationHistoryUnavailableError,
} from './transformation-history.service';

jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
}));

const OWNER = '11111111-2222-4333-8444-555555555555';
const SNAPSHOT = '2026-12-08T10:00:00.123456Z';
const ID = '6f1c2a4e-1111-4222-8333-944455556666';
const TRAVERSAL = {
  snapshotAt: SNAPSHOT,
  issuedAt: '2026-12-08T10:00:00.200Z',
  expiresAt: '2026-12-08T10:15:00.200Z',
};
const ROW = {
  id: ID,
  type: TransformationType.FILE,
  sourceFormat: 'csv',
  targetFormat: 'json',
  status: TransformationStatus.SUCCESS,
  inputSize: 120,
  outputSize: 240,
  durationMs: 15,
  errorCode: null,
  createdAt: new Date('2026-12-01T09:00:00.000Z'),
  createdAtExact: '2026-12-01T09:00:00.000001Z',
  storageStatus: TransformationStorageStatus.NOT_REQUESTED,
  storedFileUntil: null,
};
const SET_TIMEOUT_SQL = `SET LOCAL statement_timeout = '2s'`;

function pgError(code: string): QueryFailedError {
  const error = new QueryFailedError('SELECT ...', [], new Error('boom'));
  (error.driverError as unknown as { code: string }).code = code;
  return error;
}

describe('TransformationHistoryService', () => {
  let query: jest.Mock<Promise<unknown[]>, [string, unknown[]?]>;
  let codec: { decode: jest.Mock; startTraversal: jest.Mock };
  let logError: jest.SpyInstance;
  let service: TransformationHistoryService;

  const params = (
    input: TransformationHistoryQueryInput = {},
    cursor: string | null = null,
  ) => ({ cursor, query: normalizeTransformationHistoryQuery(input) });

  /** The SQL texts sent to the database, in order. */
  const sentSql = (): string[] => query.mock.calls.map((call) => call[0]);

  beforeEach(() => {
    query = jest.fn((sql: string): Promise<unknown[]> => {
      if (sql.startsWith('SET LOCAL')) return Promise.resolve([]);
      if (sql === HISTORY_SNAPSHOT_SQL)
        return Promise.resolve([{ snapshotAt: SNAPSHOT }]);
      return Promise.resolve([ROW]);
    });
    codec = {
      decode: jest.fn(),
      startTraversal: jest.fn().mockReturnValue(TRAVERSAL),
    };
    service = new TransformationHistoryService(
      { query } as unknown as Repository<Transformation>,
      codec as unknown as TransformationHistoryCursorCodec,
    );
    logError = jest
      .spyOn(service['logger'], 'error')
      .mockImplementation(() => undefined);
  });

  it('first page: sets the timeout, takes the snapshot from the DB, then reads limit + 1 of the owner', async () => {
    const result = await service.readRows(OWNER, params({ limit: 5 }));

    expect(sentSql().slice(0, 2)).toEqual([
      SET_TIMEOUT_SQL,
      HISTORY_SNAPSHOT_SQL,
    ]);
    expect(codec.startTraversal).toHaveBeenCalledWith(SNAPSHOT);
    expect(query.mock.calls[2][1]).toEqual([OWNER, SNAPSHOT, 6]);
    expect(result).toEqual({
      query: normalizeTransformationHistoryQuery({ limit: 5 }),
      traversal: TRAVERSAL,
      rows: [ROW],
    });
  });

  it('next page: keeps the cursor traversal and continues after its position', async () => {
    const cursor: TransformationHistoryCursor = {
      ...TRAVERSAL,
      snapshotAt: '2026-12-08T09:00:00.000001Z',
      lastCreatedAt: ROW.createdAtExact,
      lastId: ID,
    };
    codec.decode.mockReturnValue(cursor);

    const result = await service.readRows(OWNER, params({}, 'signed.cursor'));

    expect(codec.decode).toHaveBeenCalledWith(
      'signed.cursor',
      normalizeTransformationHistoryQuery({}),
    );
    expect(sentSql()).not.toContain(HISTORY_SNAPSHOT_SQL);
    expect(codec.startTraversal).not.toHaveBeenCalled();
    expect(query.mock.calls[1][1]).toEqual([
      OWNER,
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

    await expect(service.readRows(OWNER, params({}, 'bad'))).rejects.toBe(
      invalid,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('passes the codec 503 (keys not ready) through, without the database', async () => {
    const unavailable = new TransformationHistoryCursorUnavailableError(
      'cursor_key',
    );
    codec.decode.mockImplementation(() => {
      throw unavailable;
    });

    await expect(service.readRows(OWNER, params({}, 'c'))).rejects.toBe(
      unavailable,
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('maps a statement timeout to 503 query_timeout', async () => {
    query.mockImplementation((sql: string) =>
      sql.startsWith('SET LOCAL')
        ? Promise.resolve([])
        : Promise.reject(pgError('57014')),
    );

    const error = await service
      .readRows(OWNER, params())
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(TransformationHistoryUnavailableError);
    expect((error as TransformationHistoryUnavailableError).reason).toBe(
      'query_timeout',
    );
    expect((error as TransformationHistoryUnavailableError).getStatus()).toBe(
      503,
    );
  });

  it('maps any other database error to 503 database, logging only its name', async () => {
    query.mockRejectedValue(new Error('connect ECONNREFUSED secret.csv'));

    const error = await service
      .readRows(OWNER, params())
      .catch((e: unknown) => e);

    expect((error as TransformationHistoryUnavailableError).reason).toBe(
      'database',
    );
    expect(logError).toHaveBeenCalledWith(
      'Transformation history read failed, reason=database: Error',
    );
  });
});

describe('TransformationHistoryService.readPage', () => {
  const config = {
    get: (key: keyof Config) =>
      (
        ({
          TRANSFORMATION_HISTORY_CURSOR_ACTIVE_KEY_ID: 'h1',
          TRANSFORMATION_HISTORY_CURSOR_HMAC_KEYS: new Map([
            ['h1', 'h'.repeat(32)],
          ]),
        }) as Partial<Config>
      )[key],
  } as unknown as ConfigService;
  const codec = new TransformationHistoryCursorCodec(
    new TransformationHistoryCursorKeys(config),
  );
  let rows: (typeof ROW)[];
  let service: TransformationHistoryService;

  /**
   * `count` rows in page order, all in the same millisecond: they differ
   * only in the microseconds of `createdAtExact` and in the id.
   */
  const makeRows = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      ...ROW,
      id: `6f1c2a4e-1111-4222-8333-${String(i + 1).padStart(12, '0')}`,
      createdAtExact: `2026-12-01T09:00:00.00000${9 - i}Z`,
    }));

  const params = (
    input: TransformationHistoryQueryInput = {},
    cursor: string | null = null,
  ) => ({ cursor, query: normalizeTransformationHistoryQuery(input) });

  beforeEach(() => {
    rows = [];
    const query = jest.fn((sql: string): Promise<unknown[]> => {
      if (sql.startsWith('SET LOCAL')) return Promise.resolve([]);
      if (sql === HISTORY_SNAPSHOT_SQL)
        return Promise.resolve([{ snapshotAt: SNAPSHOT }]);
      return Promise.resolve(rows);
    });
    service = new TransformationHistoryService(
      { query } as unknown as Repository<Transformation>,
      codec,
    );
  });

  it('returns an empty page with no cursor', async () => {
    await expect(service.readPage(OWNER, params())).resolves.toEqual({
      items: [],
      nextCursor: null,
    });
  });

  it('returns exactly limit rows with no cursor when there is no extra row', async () => {
    rows = makeRows(3);

    const page = await service.readPage(OWNER, params({ limit: 3 }));

    expect(page.items.map((item) => item.id)).toEqual(rows.map((r) => r.id));
    expect(page.nextCursor).toBeNull();
  });

  it('drops the extra row and points the cursor at the last returned one, to the microsecond', async () => {
    rows = makeRows(4);

    const page = await service.readPage(OWNER, params({ limit: 3 }));

    expect(page.items).toHaveLength(3);
    expect(page.items.map((item) => item.id)).not.toContain(rows[3].id);
    expect(
      codec.decode(
        page.nextCursor!,
        normalizeTransformationHistoryQuery({ limit: 3 }),
      ),
    ).toMatchObject({
      snapshotAt: SNAPSHOT,
      lastCreatedAt: rows[2].createdAtExact,
      lastId: rows[2].id,
    });
  });

  it('signs the cursor for the same limit and filters only', async () => {
    rows = makeRows(2);
    const input = { limit: 1, type: TransformationType.FILE } as const;

    const page = await service.readPage(OWNER, params(input));

    expect(() =>
      codec.decode(
        page.nextCursor!,
        normalizeTransformationHistoryQuery({ ...input, limit: 2 }),
      ),
    ).toThrow(BadRequestException);
  });

  it('keeps the first page traversal (snapshot and TTL) on the next pages', async () => {
    rows = makeRows(3).slice(0, 2);
    const query = normalizeTransformationHistoryQuery({ limit: 1 });
    const first = await service.readPage(OWNER, params({ limit: 1 }));
    const firstCursor = codec.decode(first.nextCursor!, query);

    rows = makeRows(3).slice(1);
    const second = await service.readPage(
      OWNER,
      params({ limit: 1 }, first.nextCursor),
    );
    const secondCursor = codec.decode(second.nextCursor!, query);

    expect(secondCursor.snapshotAt).toBe(firstCursor.snapshotAt);
    expect(secondCursor.issuedAt).toBe(firstCursor.issuedAt);
    expect(secondCursor.expiresAt).toBe(firstCursor.expiresAt);
    expect(secondCursor.lastId).toBe(rows[0].id);
  });

  it('returns safe items: no userId, storage fields from the row', async () => {
    rows = makeRows(1);

    const { items } = await service.readPage(OWNER, params());

    expect(items[0]).not.toHaveProperty('userId');
    expect(items[0]).not.toHaveProperty('createdAtExact');
    expect(items[0]).toMatchObject({
      storageStatus: 'not_requested',
      hasStoredFile: false,
      fileExpiresAt: null,
    });
  });

  it('is 503 when the next cursor cannot be signed: never a page without its cursor', async () => {
    rows = makeRows(2);
    const activeKey = jest
      .spyOn(codec['keys'], 'activeKey')
      .mockReturnValue(null);

    try {
      const error = await service
        .readPage(OWNER, params({ limit: 1 }))
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(TransformationHistoryCursorUnavailableError);
      expect(
        (error as TransformationHistoryCursorUnavailableError).reason,
      ).toBe('cursor_key');
    } finally {
      activeKey.mockRestore();
    }
  });
});
