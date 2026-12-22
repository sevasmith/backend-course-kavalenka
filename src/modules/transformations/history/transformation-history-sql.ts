import {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from '../transformation.types';
import type { TransformationHistoryCursorPosition } from './transformation-history-cursor';
import type { TransformationHistoryQuery } from './transformation-history-query';

/**
 * A timestamp as RFC 3339 UTC with all 6 fractional digits: the canonical
 * form of `parseUtcDateTime`, so the cursor codec accepts it as is.
 * Postgres keeps microseconds and a JS `Date` only milliseconds, so the
 * snapshot and the cursor position are read as this text, never as a
 * `Date`, or rows created in the same millisecond could be skipped or
 * repeated.
 */
const RFC3339_UTC_MICROS = `'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'`;

/**
 * The DB clock, read once on the first page of a traversal, so every app
 * instance serving the same traversal uses one boundary.
 *
 * `created_at` itself comes from the app clock (the start of the attempt,
 * set by `TransformationService`), so app/DB clock skew can put a row on
 * the other side of the boundary. Existing rows are still never repeated
 * or skipped; such a row only shows on a new first page, like a row that
 * arrives late (plan 2.3, Note 5).
 */
export const HISTORY_SNAPSHOT_SQL = `SELECT to_char(now() AT TIME ZONE 'UTC', ${RFC3339_UTC_MICROS}) AS "snapshotAt"`;

/**
 * One row of a page: only the columns of `TransformationHistoryItem`
 * (theory 2.3 §1.3.4), plus `created_at` as exact text for the next
 * cursor. Never `user_id` or `completed_at`, and never `stored_file_key` or
 * `storage_error_code` (theory 2.4 §1.3.4): a value that is not read can't
 * leak.
 */
export interface TransformationHistoryRow {
  id: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  status: TransformationStatus;
  inputSize: number;
  outputSize: number | null;
  durationMs: number;
  errorCode: string | null;
  createdAt: Date;
  /** `created_at` with microseconds, for the next cursor position. */
  createdAtExact: string;
  storageStatus: TransformationStorageStatus;
  /** Set only when `available` (`CHK_transformations_storage_state`). */
  storedFileUntil: Date | null;
}

const SELECT_COLUMNS = `t.id AS "id",
  t.type AS "type",
  t.source_format AS "sourceFormat",
  t.target_format AS "targetFormat",
  t.status AS "status",
  t.input_size AS "inputSize",
  t.output_size AS "outputSize",
  t.duration_ms AS "durationMs",
  t.error_code AS "errorCode",
  t.created_at AS "createdAt",
  to_char(t.created_at AT TIME ZONE 'UTC', ${RFC3339_UTC_MICROS}) AS "createdAtExact",
  t.storage_status AS "storageStatus",
  t.stored_file_until AS "storedFileUntil"`;

export interface TransformationHistorySql {
  sql: string;
  params: unknown[];
}

/**
 * Builds the keyset query of one history page (plan 2.3, task 4).
 *
 * Every SQL fragment is a fixed string; every value (the owner, the
 * snapshot, the position, the filters, the limit) is a `$n` parameter, so
 * no input can change the SQL itself.
 *
 * - `user_id` first: with `created_at, id` it is the order of
 *   `IDX_transformations_user_created_id`, so Postgres reads one owner's
 *   rows straight from the index, already sorted;
 * - `created_at < snapshotAt` on every page: rows recorded after the first
 *   page never show up mid-traversal;
 * - the tuple comparison continues strictly after the last row, using the
 *   whole key, so rows with the same `created_at` are neither skipped nor
 *   repeated;
 * - `createdAtFrom` is inclusive, `createdAtTo` exclusive (see
 *   `TransformationHistoryQuery`);
 * - no `JOIN users` (the owner is already known) and no `OFFSET` (it would
 *   read and throw away every earlier row);
 * - `limit + 1` rows: the extra one only says whether there is a next page.
 */
export function buildTransformationHistorySql(
  ownerId: string,
  query: TransformationHistoryQuery,
  snapshotAt: string,
  position: TransformationHistoryCursorPosition | null,
): TransformationHistorySql {
  const params: unknown[] = [];
  const param = (value: unknown, cast?: string): string => {
    params.push(value);
    return cast ? `$${params.length}::${cast}` : `$${params.length}`;
  };

  const where = [
    `t.user_id = ${param(ownerId, 'uuid')}`,
    `t.created_at < ${param(snapshotAt, 'timestamptz')}`,
  ];

  if (position) {
    where.push(
      `(t.created_at, t.id) < (${param(position.lastCreatedAt, 'timestamptz')}, ${param(position.lastId, 'uuid')})`,
    );
  }

  // The enum casts name the Postgres types from the entity (`enumName`).
  if (query.type !== null) {
    where.push(`t.type = ${param(query.type, 'transformation_type')}`);
  }
  if (query.sourceFormat !== null) {
    where.push(`t.source_format = ${param(query.sourceFormat)}`);
  }
  if (query.targetFormat !== null) {
    where.push(`t.target_format = ${param(query.targetFormat)}`);
  }
  if (query.status !== null) {
    where.push(`t.status = ${param(query.status, 'transformation_status')}`);
  }
  if (query.createdAtFrom !== null) {
    where.push(`t.created_at >= ${param(query.createdAtFrom, 'timestamptz')}`);
  }
  if (query.createdAtTo !== null) {
    where.push(`t.created_at < ${param(query.createdAtTo, 'timestamptz')}`);
  }

  const sql = `SELECT ${SELECT_COLUMNS}
FROM transformations t
WHERE ${where.join('\n  AND ')}
ORDER BY t.created_at DESC, t.id DESC
LIMIT ${param(query.limit + 1)}`;

  return { sql, params };
}
