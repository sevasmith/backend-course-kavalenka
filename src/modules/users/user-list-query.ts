import { createHmac } from 'node:crypto';

import { normalizeDisplayName, normalizeEmail } from './dto/user-fields';
import { UserStatus } from './user.types';

/** Page size when the client sends no `limit` (theory 1.7). */
export const USER_LIST_DEFAULT_LIMIT = 20;

/** The largest page a client may ask for (theory 1.7). */
export const USER_LIST_MAX_LIMIT = 100;

/** Domain prefix of the `queryTag` HMAC, so it can't pass for a cursor signature. */
const QUERY_TAG_DOMAIN = 'users-list-query';

export type UserListSearchBy = 'id' | 'email' | 'displayName';
export type UserListSort = 'createdAt' | 'id';
export type UserListOrder = 'asc' | 'desc';

/**
 * The list query as it arrives from validation (task 5): every field is
 * optional, `searchBy` and `q` are both present or both absent, and never
 * together with `searchText`. The dates are already canonical (see
 * `parseUtcDateTime`).
 */
export interface UserListQueryInput {
  limit?: number;
  searchBy?: UserListSearchBy;
  q?: string;
  /** The `search` parameter. */
  searchText?: string;
  status?: UserStatus;
  createdAfter?: string;
  createdBefore?: string;
  sort?: UserListSort;
  order?: UserListOrder;
}

/** The search: one field and its normalized value. */
export interface UserListSearch {
  by: UserListSearchBy;
  q: string;
}

/**
 * The canonical form of a list query: defaults filled in, `q` normalized,
 * absent filters as `null`. Two requests that mean the same search have
 * equal canonical queries, and so equal `queryTag`s.
 *
 * `createdAfter` is inclusive and `createdBefore` exclusive, like the period
 * of the transformation history: neighbouring periods share a boundary with
 * no gap and no overlap. `task.md` names the filters but not their edges.
 * Both are UTC text with microseconds, never a `Date`, which would drop them.
 */
export interface UserListQuery {
  limit: number;
  /** The theory's search: `searchBy` + `q`, one field. */
  search: UserListSearch | null;
  /** The search of `task.md`: a substring of `email` or `displayName`. */
  searchText: string | null;
  status: UserStatus | null;
  createdAfter: string | null;
  createdBefore: string | null;
  sort: UserListSort;
  order: UserListOrder;
}

/**
 * Normalizes `q` the way the database will compare it:
 * - `email`: trim + lowercase, the same rule as registration;
 * - `displayName`: trim Unicode whitespace + NFC, as names are stored. Case
 *   is kept here: the SQL applies `lower()` on both sides (task 6);
 * - `id`: exact comparison, so the value is used as sent.
 */
function normalizeSearchValue(by: UserListSearchBy, q: string): string {
  switch (by) {
    case 'email':
      return normalizeEmail(q) as string;
    case 'displayName':
      return normalizeDisplayName(q) as string;
    case 'id':
      return q;
  }
}

/** Fills in the defaults and normalizes the searches. Validation is not done here. */
export function normalizeUserListQuery(
  input: UserListQueryInput,
): UserListQuery {
  const search =
    input.searchBy !== undefined && input.q !== undefined
      ? {
          by: input.searchBy,
          q: normalizeSearchValue(input.searchBy, input.q),
        }
      : null;

  return {
    limit: input.limit ?? USER_LIST_DEFAULT_LIMIT,
    search,
    // Trim + NFC, like a `displayName` search; the SQL applies `lower()`.
    searchText:
      input.searchText !== undefined
        ? (normalizeDisplayName(input.searchText) as string)
        : null,
    status: input.status ?? null,
    createdAfter: input.createdAfter ?? null,
    createdBefore: input.createdBefore ?? null,
    sort: input.sort ?? 'createdAt',
    order: input.order ?? 'desc',
  };
}

/**
 * One fixed serialization of the canonical query. A JSON array, not an
 * object: the position, not key order, says which field is which, and JSON
 * escaping means no search value can fake a field boundary.
 *
 * Adding a field here changes every tag, so the cursors issued before a
 * deploy answer 400 `invalid_cursor` and the client starts again from the
 * first page. They live 15 minutes anyway.
 */
function serializeUserListQuery(query: UserListQuery): string {
  return JSON.stringify([
    query.limit,
    query.search?.by ?? null,
    query.search?.q ?? null,
    query.status,
    query.sort,
    query.order,
    query.searchText,
    query.createdAfter,
    query.createdBefore,
  ]);
}

/**
 * `queryTag`: HMAC-SHA256 of the canonical query with the `users-list-query`
 * prefix, as base64url. Keyed, not plain SHA-256, so a tag can't be checked
 * offline against a dictionary of emails or name prefixes.
 *
 * The key is passed in: a new cursor uses the active key, a received cursor
 * must be checked with the key of its own `kid` (task 4).
 */
export function userListQueryTag(query: UserListQuery, key: Buffer): string {
  return createHmac('sha256', key)
    .update(`${QUERY_TAG_DOMAIN}:`)
    .update(serializeUserListQuery(query))
    .digest('base64url');
}
