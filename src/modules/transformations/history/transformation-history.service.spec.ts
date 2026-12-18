import { BadRequestException } from '@nestjs/common';
import { QueryFailedError, Repository } from 'typeorm';

import { Transformation } from '../transformation.entity';
import {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';
import {
  TransformationHistoryCursor,
  TransformationHistoryCursorCodec,
  TransformationHistoryCursorUnavailableError,
} from './transformation-history-cursor';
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
