import { ApiProperty } from '@nestjs/swagger';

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
 * A class, not an interface, so the `@ApiProperty` decorators describe it
 * in the OpenAPI document (task 12). The decorators change nothing at
 * runtime: `toTransformationHistoryItem` builds plain objects.
 */
export class TransformationHistoryItem {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    enum: Object.values(TransformationType),
    enumName: 'TransformationType',
    description: '`file` for text formats (2.1), `image` for images (2.2).',
  })
  type: TransformationType;

  @ApiProperty({ example: 'csv' })
  sourceFormat: string;

  @ApiProperty({ example: 'json' })
  targetFormat: string;

  @ApiProperty({
    enum: Object.values(TransformationStatus),
    enumName: 'TransformationStatus',
  })
  status: TransformationStatus;

  @ApiProperty({ type: 'integer', minimum: 0, description: 'Bytes.' })
  inputSize: number;

  @ApiProperty({
    type: 'integer',
    minimum: 0,
    nullable: true,
    description: 'Bytes of the result; `null` when `status` is `error`.',
  })
  outputSize: number | null;

  @ApiProperty({ type: 'integer', minimum: 0 })
  durationMs: number;

  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'A safe `task.md` code when `status` is `error`, never a library ' +
      'message; `null` on success.',
    example: null,
  })
  errorCode: string | null;

  /** Start of the attempt, RFC 3339 UTC. */
  @ApiProperty({
    format: 'date-time',
    description: 'Start of the attempt, UTC.',
    example: '2026-01-01T12:00:00.000Z',
  })
  createdAt: string;

  @ApiProperty({
    enum: Object.values(TransformationStorageStatus),
    enumName: 'TransformationStorageStatus',
    description:
      'Where the saved result is: `not_requested` without `save=true`, ' +
      '`pending` until the background write is done, then `available`, or ' +
      '`error` if the result could not be saved or its file has expired.',
  })
  storageStatus: TransformationStorageStatus;

  @ApiProperty({
    description: '`true` only when `storageStatus` is `available`.',
  })
  hasStoredFile: boolean;

  /** When the saved file expires, RFC 3339 UTC; `null` without one. */
  @ApiProperty({
    type: String,
    format: 'date-time',
    nullable: true,
    description:
      'When the saved file expires, UTC; `null` unless `storageStatus` is ' +
      '`available`.',
    example: null,
  })
  fileExpiresAt: string | null;
}

/** The `200` answer of both history endpoints. */
export class TransformationHistoryPage {
  @ApiProperty({
    type: [TransformationHistoryItem],
    description:
      'At most `limit` items, newest first (`createdAt` then `id`, both ' +
      'descending). May be empty.',
  })
  items: TransformationHistoryItem[];

  /** The cursor of the next page; `null` on the last one. */
  @ApiProperty({
    type: String,
    nullable: true,
    description:
      'Opaque signed cursor of the next page; send it back as `cursor` with ' +
      'the same `limit` and filters. Valid for 15 minutes from the first ' +
      'page. `null` on the last page.',
    example: 'eyJ2IjoxLCJraWQiOiJrMSJ9.c2lnbmF0dXJl',
  })
  nextCursor: string | null;
}

/**
 * Builds a history item from an allowlist: each public field is copied by
 * name, never by spreading the row, so a column added to the query later
 * (or the exact `createdAtExact` used only for the cursor) cannot reach the
 * response.
 *
 * `createdAt` goes out like every other date of the API (`toISOString`).
 *
 * `hasStoredFile` follows `storageStatus` alone (theory 2.4 §1.3.4). An
 * expired file therefore stays `true` until the cleanup removes it;
 * `fileExpiresAt` tells the client, and the download checks the deadline.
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
    storageStatus: row.storageStatus,
    hasStoredFile: row.storageStatus === TransformationStorageStatus.AVAILABLE,
    fileExpiresAt: row.storedFileUntil?.toISOString() ?? null,
  };
}
