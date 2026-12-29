import { UserListCursorPosition } from './user-list-cursor';
import { UserListOrder, UserListQuery, UserListSort } from './user-list-query';
import { UserStatus } from './user.types';

/**
 * A timestamp as RFC 3339 UTC with all 6 fractional digits. Postgres keeps
 * microseconds; a JS `Date` keeps only milliseconds, so the snapshot and the
 * cursor position are read as this text, never as a `Date`, or two users
 * created in the same millisecond could be skipped or repeated.
 */
const RFC3339_UTC_MICROS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/** The DB clock, read once on the first page of a traversal. */
export const SNAPSHOT_SQL = `SELECT to_char(now() AT TIME ZONE 'UTC', ${RFC3339_UTC_MICROS}) AS "snapshotAt"`;

/**
 * One row of a page: the seven safe-profile columns, plus `created_at` as
 * exact text for the next cursor. Never `password_hash` or anything else.
 */
export interface UserListRow {
  id: string;
  email: string;
  displayName: string | null;
  photoKey: string | null;
  status: UserStatus;
  createdAt: Date;
  updatedAt: Date;
  /** `created_at` with microseconds, for the next cursor position. */
  createdAtExact: string;
}

const SELECT_COLUMNS = `u.id AS "id",
  u.email AS "email",
  u.display_name AS "displayName",
  u.photo_key AS "photoKey",
  u.status AS "status",
  u.created_at AS "createdAt",
  u.updated_at AS "updatedAt",
  to_char(u.created_at AT TIME ZONE 'UTC', ${RFC3339_UTC_MICROS}) AS "createdAtExact"`;

/**
 * The key of each sort: the sort column, then the other immutable column as
 * the tie-breaker, so the order is total. The casts tell Postgres the type
 * of the text parameters from the cursor. Fixed strings: the client picks a
 * variant by name, it never sends a column.
 */
const SORT_KEYS: Record<UserListSort, { columns: string; casts: string[] }> = {
  createdAt: {
    columns: '(u.created_at, u.id)',
    casts: ['timestamptz', 'uuid'],
  },
  id: {
    columns: '(u.id, u.created_at)',
    casts: ['uuid', 'timestamptz'],
  },
};

const ORDER_BY: Record<UserListSort, Record<UserListOrder, string>> = {
  createdAt: {
    asc: 'u.created_at ASC, u.id ASC',
    desc: 'u.created_at DESC, u.id DESC',
  },
  id: {
    asc: 'u.id ASC, u.created_at ASC',
    desc: 'u.id DESC, u.created_at DESC',
  },
};

/** `desc` continues with smaller tuples, `asc` with larger ones. */
const AFTER: Record<UserListOrder, '<' | '>'> = { asc: '>', desc: '<' };

/** Escapes `\`, `%` and `_`, so in a `LIKE` they match only themselves. */
function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

/**
 * Makes `q` a literal `LIKE` prefix. Without the escaping, `q=a%` would match
 * every email starting with `a`.
 */
export function likePrefix(q: string): string {
  return `${escapeLike(q)}%`;
}

/** Makes `search` a literal `LIKE` substring. */
export function likeSubstring(text: string): string {
  return `%${escapeLike(text)}%`;
}

export interface UserListSql {
  sql: string;
  params: unknown[];
}

/**
 * Builds the keyset query of one page (theory 1.7 §1.3.1, steps 6–7).
 *
 * Every fragment is a fixed string chosen by `query.sort` / `query.order` /
 * `query.search.by`; every value (`snapshotAt`, the position, `q`,
 * `search`, `status`, the dates, the limit) is a `$n` parameter. So no input
 * can change the SQL itself.
 *
 * - `created_at < snapshotAt` on every page: users created after the first
 *   page never show up mid-traversal;
 * - the tuple comparison continues strictly after the last row, using the
 *   whole key, so equal `created_at` values are neither skipped nor
 *   repeated;
 * - `limit + 1` rows: the extra one only says whether there is a next page.
 *
 * A search by `id` must already be a UUID (the service checks it): cast to
 * `uuid`, anything else would make Postgres throw.
 */
export function buildUserListSql(
  query: UserListQuery,
  snapshotAt: string,
  position: UserListCursorPosition | null,
): UserListSql {
  const params: unknown[] = [];
  const param = (value: unknown, cast?: string): string => {
    params.push(value);
    return cast ? `$${params.length}::${cast}` : `$${params.length}`;
  };

  const where = [`u.created_at < ${param(snapshotAt, 'timestamptz')}`];

  if (position) {
    const key = SORT_KEYS[query.sort];
    where.push(
      `${key.columns} ${AFTER[query.order]} (${param(position.lastSortValue, key.casts[0])}, ${param(position.lastTieBreaker, key.casts[1])})`,
    );
  }

  if (query.status) {
    where.push(`u.status = ${param(query.status)}`);
  }

  if (query.search) {
    const { by, q } = query.search;
    switch (by) {
      case 'id':
        where.push(`u.id = ${param(q, 'uuid')}`);
        break;
      case 'email':
        // Matches `users_list_email_prefix_idx` (text_pattern_ops).
        where.push(`u.email LIKE ${param(likePrefix(q))} ESCAPE '\\'`);
        break;
      case 'displayName':
        // The same expression as `users_list_name_prefix_idx`. Postgres
        // `lower()` on both sides, not JS `toLowerCase()`, so both use the
        // same rules. `IS NOT NULL` lets the planner use the partial index.
        where.push(
          `u.display_name IS NOT NULL`,
          `lower(normalize(u.display_name, NFC)) LIKE lower(${param(likePrefix(q))}) ESCAPE '\\'`,
        );
        break;
    }
  }

  if (query.searchText !== null) {
    // Both columns are in `users_list_search_trgm_idx`. The name expression
    // must stay the same as there. A user without a name can still match by
    // email: `true OR NULL` is true. Emails are stored in lower case.
    const pattern = `lower(${param(likeSubstring(query.searchText))})`;
    where.push(
      `(u.email LIKE ${pattern} ESCAPE '\\' OR lower(normalize(u.display_name, NFC)) LIKE ${pattern} ESCAPE '\\')`,
    );
  }

  if (query.createdAfter !== null) {
    where.push(`u.created_at >= ${param(query.createdAfter, 'timestamptz')}`);
  }
  if (query.createdBefore !== null) {
    where.push(`u.created_at < ${param(query.createdBefore, 'timestamptz')}`);
  }

  const sql = `SELECT ${SELECT_COLUMNS}
FROM users u
WHERE ${where.join('\n  AND ')}
ORDER BY ${ORDER_BY[query.sort][query.order]}
LIMIT ${param(query.limit + 1)}`;

  return { sql, params };
}
