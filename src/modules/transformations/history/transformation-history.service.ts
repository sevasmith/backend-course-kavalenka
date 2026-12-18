import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isQueryCanceled } from '@/core/database/pg-errors';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { Transformation } from '../transformation.entity';
import { TransformationHistoryCursorCodec } from './transformation-history-cursor';
import type {
  TransformationHistoryCursor,
  TransformationHistoryCursorPosition,
  TransformationHistoryTraversal,
} from './transformation-history-cursor';
import {
  toTransformationHistoryItem,
  TransformationHistoryPage,
} from './transformation-history-item';
import type { TransformationHistoryParams } from './transformation-history-params';
import type { TransformationHistoryQuery } from './transformation-history-query';
import {
  buildTransformationHistorySql,
  HISTORY_SNAPSHOT_SQL,
  TransformationHistoryRow,
} from './transformation-history-sql';

/**
 * How long the page query may run. Fixed, never from input, so it is safe
 * to put into the `SET LOCAL` text (which takes no parameters).
 */
const QUERY_TIMEOUT = '2s';

/**
 * Why the history failed with a 503. Fixed names only, never the error
 * message (it may contain the SQL and its values):
 * - `query_timeout`: the query ran past `QUERY_TIMEOUT`;
 * - `database`: any other database error.
 */
export type TransformationHistoryFailureReason = 'database' | 'query_timeout';

/** A 503 that knows its reason; the body is the neutral `service_unavailable`. */
export class TransformationHistoryUnavailableError extends ServiceUnavailableException {
  constructor(readonly reason: TransformationHistoryFailureReason) {
    super(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'The transformation history is temporarily unavailable',
      ),
    );
  }
}

/**
 * The rows of one page, at most `limit + 1`, and the traversal they belong
 * to. `readPage` turns them into `{ items, nextCursor }`.
 */
export interface TransformationHistoryRows {
  query: TransformationHistoryQuery;
  traversal: TransformationHistoryTraversal;
  rows: TransformationHistoryRow[];
}

/** Where a page ended, as the cursor stores it: the last row's exact key. */
function positionOf(
  row: TransformationHistoryRow,
): TransformationHistoryCursorPosition {
  return { lastCreatedAt: row.createdAtExact, lastId: row.id };
}

/**
 * Reads one page of one owner's transformation history (theory 2.3,
 * plan task 4). Shared by Self and Admin: the caller has already passed
 * authentication and RBAC and decided whose history it is (`sub` for Self,
 * the looked-up `userId` for Admin).
 */
@Injectable()
export class TransformationHistoryService {
  private readonly logger = new Logger(TransformationHistoryService.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    private readonly cursorCodec: TransformationHistoryCursorCodec,
  ) {}

  /**
   * One page (plan 2.3, task 5): at most `limit` safe items and the cursor
   * of the next page, `null` at the end.
   *
   * The extra row (`limit + 1`) is never returned: it only proves there is
   * a next page. The cursor points at the last *returned* row, with its
   * exact `created_at`, and keeps the traversal of the first page, so the
   * snapshot stays fixed and the 15-minute TTL is never extended.
   */
  async readPage(
    ownerId: string,
    params: TransformationHistoryParams,
  ): Promise<TransformationHistoryPage> {
    const { query, traversal, rows } = await this.readRows(ownerId, params);

    const hasNext = rows.length > query.limit;
    const pageRows = hasNext ? rows.slice(0, query.limit) : rows;
    const items = pageRows.map(toTransformationHistoryItem);
    const nextCursor = hasNext
      ? this.cursorCodec.encode(
          query,
          traversal,
          positionOf(pageRows[pageRows.length - 1]),
        )
      : null;

    return { items, nextCursor };
  }

  /**
   * 1. A cursor is checked first, without the database: a bad one is a 400
   *    `invalid_cursor` (a key ring that is not ready a 503), never a
   *    database error.
   * 2. The page is read; any database error, the timeout included, is 503.
   *    Nothing partial is returned.
   */
  async readRows(
    ownerId: string,
    { cursor, query }: TransformationHistoryParams,
  ): Promise<TransformationHistoryRows> {
    const decoded = cursor ? this.cursorCodec.decode(cursor, query) : null;

    try {
      return await this.queryPage(ownerId, query, decoded);
    } catch (error) {
      const reason: TransformationHistoryFailureReason = isQueryCanceled(error)
        ? 'query_timeout'
        : 'database';
      // Error name only: the message may contain the query and its values.
      this.logger.error(
        `Transformation history read failed, reason=${reason}: ${(error as Error).name}`,
      );
      throw new TransformationHistoryUnavailableError(reason);
    }
  }

  /**
   * One transaction, so `SET LOCAL` applies to the snapshot and the page
   * query and ends with them: the pooled connection goes back with the
   * default timeout. The commit is inside, so a failed commit is caught by
   * `readRows` too.
   */
  @Transactional()
  private async queryPage(
    ownerId: string,
    query: TransformationHistoryQuery,
    cursor: TransformationHistoryCursor | null,
  ): Promise<TransformationHistoryRows> {
    await this.transformationsRepository.query(
      `SET LOCAL statement_timeout = '${QUERY_TIMEOUT}'`,
    );

    // First page: the snapshot comes from the DB clock. Later pages keep
    // the traversal of their cursor, so the boundary and the TTL stay fixed.
    const traversal: TransformationHistoryTraversal = cursor
      ? {
          snapshotAt: cursor.snapshotAt,
          issuedAt: cursor.issuedAt,
          expiresAt: cursor.expiresAt,
        }
      : this.cursorCodec.startTraversal(await this.readSnapshot());

    const { sql, params } = buildTransformationHistorySql(
      ownerId,
      query,
      traversal.snapshotAt,
      cursor,
    );
    const rows: TransformationHistoryRow[] =
      await this.transformationsRepository.query(sql, params);
    return { query, traversal, rows };
  }

  private async readSnapshot(): Promise<string> {
    const [row]: { snapshotAt: string }[] =
      await this.transformationsRepository.query(HISTORY_SNAPSHOT_SQL);
    return row.snapshotAt;
  }
}
