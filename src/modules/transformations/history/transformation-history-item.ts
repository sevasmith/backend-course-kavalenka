import {
  TransformationStatus,
  TransformationStorageStatus,
  TransformationType,
} from '../transformation.types';
import type { TransformationHistoryRow } from './transformation-history-sql';

/**
 * One entry of the history (theory 2.3 §1.3.4): metadata only. No
 * `userId`, email, file name, contents, temporary path or storage key.
 *
 * A class, not an interface, so task 12 can describe it for OpenAPI.
 */
export class TransformationHistoryItem {
  id: string;
  type: TransformationType;
  sourceFormat: string;
  targetFormat: string;
  status: TransformationStatus;
  inputSize: number;
  outputSize: number | null;
  durationMs: number;
  errorCode: string | null;
  /** Start of the attempt, RFC 3339 UTC. */
  createdAt: string;
  storageStatus: TransformationStorageStatus;
  hasStoredFile: boolean;
  /** When the saved file is deleted, RFC 3339 UTC; `null` without one. */
  fileExpiresAt: string | null;
}

/** The `200` answer of both history endpoints. */
export class TransformationHistoryPage {
  items: TransformationHistoryItem[];
  /** The cursor of the next page; `null` on the last one. */
  nextCursor: string | null;
}

/**
 * Builds a history item from an allowlist: each public field is copied by
 * name, never by spreading the row, so a column added to the query later
 * (or the exact `createdAtExact` used only for the cursor) cannot reach the
 * response.
 *
 * `createdAt` goes out like every other date of the API (`toISOString`).
 * The storage fields are fixed until 2.4 adds saving (plan 2.3, Note 4).
 */
export function toTransformationHistoryItem(
  row: TransformationHistoryRow,
): TransformationHistoryItem {
  return {
    id: row.id,
    type: row.type,
    sourceFormat: row.sourceFormat,
    targetFormat: row.targetFormat,
    status: row.status,
    inputSize: row.inputSize,
    outputSize: row.outputSize,
    durationMs: row.durationMs,
    errorCode: row.errorCode,
    createdAt: row.createdAt.toISOString(),
    storageStatus: TransformationStorageStatus.NOT_REQUESTED,
    hasStoredFile: false,
    fileExpiresAt: null,
  };
}
