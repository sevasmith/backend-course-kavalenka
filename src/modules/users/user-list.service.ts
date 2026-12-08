import {
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isQueryCanceled } from '@/core/database/pg-errors';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { User } from './user.entity';
import { UserListCursorCodec } from './user-list-cursor';
import type { UserListCursor, UserListTraversal } from './user-list-cursor';
import type { UserListParams } from './user-list-params';
import type { UserListQuery } from './user-list-query';
import { buildUserListSql, SNAPSHOT_SQL, UserListRow } from './user-list-sql';

/**
 * How long the page query may run. Fixed, never from input, so it is safe
 * to put into the `SET LOCAL` text (which takes no parameters).
 */
const QUERY_TIMEOUT = '2s';

/**
 * Why the list failed with a 503. Fixed names only, never the error
 * message (it may contain the SQL and its values):
 * - `query_timeout`: the query ran past `QUERY_TIMEOUT`;
 * - `database`: any other database error.
 */
export type UserListFailureReason = 'database' | 'query_timeout';

/** A 503 that knows its reason; the body is the neutral `service_unavailable`. */
export class UserListUnavailableError extends ServiceUnavailableException {
  constructor(readonly reason: UserListFailureReason) {
    super(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'The user list is temporarily unavailable',
      ),
    );
  }
}

/**
 * The rows of one page, at most `limit + 1`, and the traversal they belong
 * to. Turning them into `{ items, nextCursor }` is the next step (task 7).
 */
export interface UserListRows {
  query: UserListQuery;
  traversal: UserListTraversal;
  rows: UserListRow[];
}

/**
 * Reads one page of the user list (theory 1.7 §1.3.1, steps 4–7).
 * The caller has already passed authentication and `users@list`.
 */
@Injectable()
export class UserListService {
  private readonly logger = new Logger(UserListService.name);

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    private readonly cursorCodec: UserListCursorCodec,
  ) {}

  /**
   * 1. A cursor is checked first, without the database: a bad one is a 400
   *    `invalid_cursor` (a missing key ring a 503), never a database error.
   * 2. The page is read; any database error, the timeout included, is 503.
   */
  async readRows({ cursor, query }: UserListParams): Promise<UserListRows> {
    const decoded = cursor ? this.cursorCodec.decode(cursor, query) : null;

    try {
      return await this.queryPage(query, decoded);
    } catch (error) {
      const reason: UserListFailureReason = isQueryCanceled(error)
        ? 'query_timeout'
        : 'database';
      // Error name only: the message may contain the query and its values.
      this.logger.error(
        `User list read failed, reason=${reason}: ${(error as Error).name}`,
      );
      throw new UserListUnavailableError(reason);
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
    query: UserListQuery,
    cursor: UserListCursor | null,
  ): Promise<UserListRows> {
    await this.usersRepository.query(
      `SET LOCAL statement_timeout = '${QUERY_TIMEOUT}'`,
    );

    // First page: the snapshot comes from the DB clock, the same clock
    // that sets `created_at`, so clock skew can't move the boundary.
    // Later pages keep the traversal of their cursor.
    const traversal: UserListTraversal = cursor
      ? {
          snapshotAt: cursor.snapshotAt,
          issuedAt: cursor.issuedAt,
          expiresAt: cursor.expiresAt,
        }
      : this.cursorCodec.startTraversal(await this.readSnapshot());

    // `users.id` is a `uuid`: a well-formed id that isn't one matches no
    // row. Sent to Postgres, the failed cast would be an error and look like
    // an outage, so there is no query at all (like `readById`).
    if (query.search?.by === 'id' && !isUUID(query.search.q)) {
      return { query, traversal, rows: [] };
    }

    const { sql, params } = buildUserListSql(
      query,
      traversal.snapshotAt,
      cursor,
    );
    const rows: UserListRow[] = await this.usersRepository.query(sql, params);
    return { query, traversal, rows };
  }

  private async readSnapshot(): Promise<string> {
    const [row]: { snapshotAt: string }[] =
      await this.usersRepository.query(SNAPSHOT_SQL);
    return row.snapshotAt;
  }
}
