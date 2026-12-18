import type {
  TransformationStatus,
  TransformationType,
} from '../transformation.types';

/** Page size when the client sends no `limit` (theory 2.3). */
export const HISTORY_DEFAULT_LIMIT = 20;

/** The largest page a client may ask for (theory 2.3). */
export const HISTORY_MAX_LIMIT = 100;

/**
 * The history query as it arrives from validation: every field is
 * optional. Dates are already in their canonical form (see
 * `parseUtcDateTime`).
 */
export interface TransformationHistoryQueryInput {
  limit?: number;
  type?: TransformationType;
  sourceFormat?: string;
  targetFormat?: string;
  status?: TransformationStatus;
  createdAtFrom?: string;
  createdAtTo?: string;
}

/**
 * The canonical form of a history query (theory 2.3 §1.3.5): the default
 * `limit` filled in and every missing filter as an explicit `null`. Two
 * requests that mean the same thing have equal canonical queries, so a
 * cursor can be checked against the current request (task 3).
 *
 * `createdAtFrom` is inclusive and `createdAtTo` exclusive. Both are UTC as
 * `YYYY-MM-DDTHH:MM:SS.ffffffZ`, always 6 fraction digits: Postgres keeps
 * microseconds, and the fixed width makes `00Z` and `00.000Z` the same value.
 */
export interface TransformationHistoryQuery {
  limit: number;
  type: TransformationType | null;
  sourceFormat: string | null;
  targetFormat: string | null;
  status: TransformationStatus | null;
  createdAtFrom: string | null;
  createdAtTo: string | null;
}

/** Fills in the default `limit` and `null` for missing filters. */
export function normalizeTransformationHistoryQuery(
  input: TransformationHistoryQueryInput,
): TransformationHistoryQuery {
  return {
    limit: input.limit ?? HISTORY_DEFAULT_LIMIT,
    type: input.type ?? null,
    sourceFormat: input.sourceFormat ?? null,
    targetFormat: input.targetFormat ?? null,
    status: input.status ?? null,
    createdAtFrom: input.createdAtFrom ?? null,
    createdAtTo: input.createdAtTo ?? null,
  };
}

/**
 * One fixed serialization of the canonical query, for the cursor (task 3).
 * A JSON array, not an object: the position, not key order, says which
 * field is which, and a missing filter is written as `null`.
 */
export function serializeTransformationHistoryQuery(
  query: TransformationHistoryQuery,
): string {
  return JSON.stringify([
    query.limit,
    query.type,
    query.sourceFormat,
    query.targetFormat,
    query.status,
    query.createdAtFrom,
    query.createdAtTo,
  ]);
}

/**
 * RFC 3339 in UTC only (`Z`), with up to 6 fraction digits. An offset such
 * as `+03:00` is refused: theory 2.3 sets the period in UTC.
 */
const UTC_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,6}))?Z$/;

/**
 * Checks a UTC date-time and returns it in the canonical form
 * (`YYYY-MM-DDTHH:MM:SS.ffffffZ`), or `null` when it is not a real moment:
 * `2026-02-30`, year `0000`, hour `24` or second `60` are refused.
 *
 * Not `new Date(value)`: it accepts many other formats, rounds to
 * milliseconds and quietly turns `2026-02-30` into March 2.
 */
export function parseUtcDateTime(value: string): string | null {
  const match = UTC_DATE_TIME.exec(value);
  if (!match) {
    return null;
  }
  const [, year, month, day, hour, minute, second, fraction = ''] = match;

  // `setUTCFullYear`, not `Date.UTC`: `Date.UTC` reads years 0–99 as 19xx.
  const date = new Date(0);
  date.setUTCFullYear(Number(year), Number(month) - 1, Number(day));
  const isRealDay =
    date.getUTCFullYear() === Number(year) &&
    date.getUTCMonth() === Number(month) - 1 &&
    date.getUTCDate() === Number(day);
  if (
    // Postgres has no year 0 ("date/time field value out of range"), so it
    // would fail the query with a 503 instead of this 400.
    Number(year) < 1 ||
    !isRealDay ||
    Number(hour) > 23 ||
    Number(minute) > 59 ||
    Number(second) > 59
  ) {
    return null;
  }

  return `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.padEnd(6, '0')}Z`;
}
