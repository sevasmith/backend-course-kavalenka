import { BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

import { parseUtcDateTime } from '@/core/time/utc-date-time';
import {
  EMAIL_MAX_LENGTH,
  normalizeDisplayName,
  normalizeEmail,
} from './dto/user-fields';
import { USER_ID_PATTERN } from './user-id';
import {
  normalizeUserListQuery,
  USER_LIST_MAX_LIMIT,
  UserListOrder,
  UserListQuery,
  UserListQueryInput,
  UserListSearchBy,
  UserListSort,
} from './user-list-query';
import { UserStatus } from './user.types';

/**
 * The only query parameters `GET /admin/users` accepts: those of theory 1.7,
 * plus `search`, `created_after` and `created_before` of `task.md` §4 (spelled
 * as there). In their canonical order (the audit log lists the names used in
 * this order).
 */
export const USER_LIST_PARAM_NAMES = [
  'cursor',
  'limit',
  'searchBy',
  'q',
  'search',
  'status',
  'created_after',
  'created_before',
  'sort',
  'order',
] as const;

const ALLOWED_PARAMS: ReadonlySet<string> = new Set(USER_LIST_PARAM_NAMES);

export const USER_LIST_SEARCH_BY_VALUES: readonly UserListSearchBy[] = [
  'id',
  'email',
  'displayName',
];
export const USER_LIST_SORT_VALUES: readonly UserListSort[] = [
  'createdAt',
  'id',
];
export const USER_LIST_ORDER_VALUES: readonly UserListOrder[] = ['asc', 'desc'];
const STATUS_VALUES: readonly UserStatus[] = Object.values(UserStatus);

/**
 * A positive decimal integer with no sign, leading zero, spaces or fraction:
 * `5` passes, `+5`, `05`, `5.0`, ` 5` and `1e2` don't. The range is checked
 * after, so this only has to stop at 3 digits.
 */
const LIMIT_PATTERN = /^[1-9]\d{0,2}$/;

/**
 * The shortest email prefix, name prefix and `search`: shorter is too broad
 * to search, and a `search` under 3 characters can't use the trigram index.
 */
export const USER_LIST_SEARCH_MIN_LENGTH = 3;

/** The longest name prefix: the `display_name` column limit. */
export const USER_LIST_NAME_SEARCH_MAX_LENGTH = 80;

/** Visible ASCII (U+0021–U+007E): no space, control or non-ASCII. */
const VISIBLE_ASCII = /^[\x21-\x7E]+$/;

/** `\p{Cc}`: exactly U+0000–U+001F and U+007F–U+009F. */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * The validated list request. `cursor` is only checked to be a single,
 * non-empty string: whether it is genuine is the codec's job, and it needs
 * the normalized `query` to check the `queryTag`.
 */
export interface UserListParams {
  cursor: string | null;
  query: UserListQuery;
}

/** Whether `q` fits its field's rule, measured after normalization. */
function isValidSearchValue(by: UserListSearchBy, q: string): boolean {
  switch (by) {
    case 'id':
      // Exact comparison: the value is used as sent, so it isn't trimmed.
      return USER_ID_PATTERN.test(q);
    case 'email': {
      const email = normalizeEmail(q) as string;
      return (
        email.length >= USER_LIST_SEARCH_MIN_LENGTH &&
        email.length <= EMAIL_MAX_LENGTH &&
        VISIBLE_ASCII.test(email)
      );
    }
    case 'displayName': {
      const name = normalizeDisplayName(q) as string;
      // Code points, not UTF-16 units, so an emoji counts as one.
      const length = [...name].length;
      return (
        length >= USER_LIST_SEARCH_MIN_LENGTH &&
        length <= USER_LIST_NAME_SEARCH_MAX_LENGTH &&
        !CONTROL_CHARACTER.test(name)
      );
    }
  }
}

/**
 * Whether `search` can match something: long enough, and no longer than the
 * longest field it searches (an email). Not only ASCII, since it may be a
 * name. Measured in code points after normalization, like a name in `q`.
 */
function isValidSearchText(value: string): boolean {
  const text = normalizeDisplayName(value) as string;
  const length = [...text].length;
  return (
    length >= USER_LIST_SEARCH_MIN_LENGTH &&
    length <= EMAIL_MAX_LENGTH &&
    !CONTROL_CHARACTER.test(text)
  );
}

function isOneOf<T extends string>(
  values: readonly T[],
  value: string,
): value is T {
  return (values as readonly string[]).includes(value);
}

/**
 * Checks the raw query of `GET /admin/users` and returns it normalized
 * (theory 1.7 §1.3.1, "Query parameters"). Every problem is collected, so
 * the client sees all of them in one 400.
 *
 * - only the documented names; an unknown one is a 400;
 * - each at most once: Fastify turns `?a=1&a=2` into an array, so an array
 *   is a repeat and a 400 (otherwise which value wins is a guess);
 * - `limit` 1–100, `searchBy` + `q` together, `q` by its field's rule,
 *   `status` / `sort` / `order` from their enums;
 * - `search` alone, without `searchBy` or `q`: two searches in one request
 *   would leave the client guessing how they combine;
 * - `created_after` / `created_before`: UTC date-times, the first earlier
 *   than the second (an empty period is a mistake, not an empty page).
 *
 * Messages name the parameter but never echo its value: a search may be an
 * email or a name, and error bodies end up in logs.
 */
export function parseUserListParams(raw: unknown): UserListParams {
  const params: Record<string, unknown> =
    typeof raw === 'object' && raw !== null
      ? (raw as Record<string, unknown>)
      : {};
  const errors: string[] = [];
  const values = new Map<string, string>();

  for (const name of Object.keys(params)) {
    const value = params[name];
    if (!ALLOWED_PARAMS.has(name)) {
      errors.push('query contains an unknown parameter');
    } else if (Array.isArray(value)) {
      errors.push(`${name} must not be repeated`);
    } else if (typeof value !== 'string') {
      errors.push(`${name} must be a string`);
    } else {
      values.set(name, value);
    }
  }

  const input: UserListQueryInput = {};

  const cursor = values.get('cursor');
  if (cursor === '') {
    errors.push('cursor must not be empty');
  }

  const limit = values.get('limit');
  if (limit !== undefined) {
    const parsed = LIMIT_PATTERN.test(limit) ? Number(limit) : NaN;
    if (parsed >= 1 && parsed <= USER_LIST_MAX_LIMIT) {
      input.limit = parsed;
    } else {
      errors.push(`limit must be an integer from 1 to ${USER_LIST_MAX_LIMIT}`);
    }
  }

  const searchBy = values.get('searchBy');
  const q = values.get('q');
  if ((searchBy === undefined) !== (q === undefined)) {
    errors.push('searchBy and q must be sent together');
  } else if (searchBy !== undefined && q !== undefined) {
    if (!isOneOf(USER_LIST_SEARCH_BY_VALUES, searchBy)) {
      errors.push(
        `searchBy must be one of: ${USER_LIST_SEARCH_BY_VALUES.join(', ')}`,
      );
    } else if (!isValidSearchValue(searchBy, q)) {
      errors.push(`q does not match the format for searchBy=${searchBy}`);
    } else {
      input.searchBy = searchBy;
      input.q = q;
    }
  }

  const search = values.get('search');
  if (search !== undefined) {
    // `in params`, not `values`: a repeated `q` is still a second search.
    if ('searchBy' in params || 'q' in params) {
      errors.push('search must not be combined with searchBy or q');
    }
    if (isValidSearchText(search)) {
      input.searchText = search;
    } else {
      errors.push(
        `search must be ${USER_LIST_SEARCH_MIN_LENGTH}-${EMAIL_MAX_LENGTH} characters after trimming, without control characters`,
      );
    }
  }

  const status = values.get('status');
  if (status !== undefined) {
    if (isOneOf(STATUS_VALUES, status)) {
      input.status = status;
    } else {
      errors.push(`status must be one of: ${STATUS_VALUES.join(', ')}`);
    }
  }

  for (const [name, field] of [
    ['created_after', 'createdAfter'],
    ['created_before', 'createdBefore'],
  ] as const) {
    const value = values.get(name);
    if (value === undefined) {
      continue;
    }
    const parsed = parseUtcDateTime(value);
    if (parsed === null) {
      errors.push(`${name} must be a UTC date-time, e.g. 2026-01-31T00:00:00Z`);
    } else {
      input[field] = parsed;
    }
  }

  // Both are in the same fixed-width form, so comparing the strings
  // compares the moments, down to the microsecond.
  if (
    input.createdAfter !== undefined &&
    input.createdBefore !== undefined &&
    input.createdAfter >= input.createdBefore
  ) {
    errors.push('created_after must be earlier than created_before');
  }

  const sort = values.get('sort');
  if (sort !== undefined) {
    if (isOneOf(USER_LIST_SORT_VALUES, sort)) {
      input.sort = sort;
    } else {
      errors.push(`sort must be one of: ${USER_LIST_SORT_VALUES.join(', ')}`);
    }
  }

  const order = values.get('order');
  if (order !== undefined) {
    if (isOneOf(USER_LIST_ORDER_VALUES, order)) {
      input.order = order;
    } else {
      errors.push(`order must be one of: ${USER_LIST_ORDER_VALUES.join(', ')}`);
    }
  }

  if (errors.length > 0) {
    // Several unknown names give one message, not one per name.
    throw new BadRequestException([...new Set(errors)]);
  }

  return {
    cursor: cursor ?? null,
    query: normalizeUserListQuery(input),
  };
}

/**
 * `@Query(UserListParamsPipe)`. A pipe runs after every guard, so the
 * 401 and the `users@list` 403 come before any of these 400s (theory 1.7:
 * the right is checked before the query is validated).
 */
@Injectable()
export class UserListParamsPipe implements PipeTransform<
  unknown,
  UserListParams
> {
  transform(raw: unknown): UserListParams {
    return parseUserListParams(raw);
  }
}
