import {
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { waitForStreamStart } from '@/core/storage/stream-start';
import { IMAGE_OUTPUT } from '../image/image-output';
import { TEXT_OUTPUT } from '../text/text-transformers';
import { Transformation } from '../transformation.entity';
import { TransformationStorageStatus } from '../transformation.types';
import type { ConvertedFile } from '../transformed-file-response';

/**
 * Why a download failed with a 503. Fixed names only, for logs:
 * - `database`: the row could not be read;
 * - `storage`: storage could not answer, or failed before the first byte;
 * - `object_missing`: the row has a key but storage has no object, so the
 *   two disagree;
 * - `size_mismatch`: the object is not as long as the saved result, so it
 *   is damaged;
 * - `unknown_format`: the row's `target_format` has no content type (a
 *   format that was removed from the app).
 */
export type TransformationDownloadFailureReason =
  | 'database'
  | 'storage'
  | 'object_missing'
  | 'size_mismatch'
  | 'unknown_format';

/** A 503 that knows its reason; the body is the neutral `service_unavailable`. */
export class TransformationDownloadUnavailableError extends ServiceUnavailableException {
  constructor(readonly reason: TransformationDownloadFailureReason) {
    super(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'The saved file is temporarily unavailable',
      ),
    );
  }
}

/** What the download needs from the row. The key stays in this service. */
interface DownloadRow {
  storageStatus: TransformationStorageStatus;
  /** Set when `available` (`CHK_transformations_storage_state`). */
  key: string;
  targetFormat: string;
  /** Set on every successful attempt (`CHK_transformations_outcome`). */
  outputSize: number;
  /** `null` without a deadline, i.e. when not `available`. */
  expired: boolean | null;
}

/**
 * The same values the transformation itself was answered with, so a
 * download matches the original response. A `Map`, so a strange format
 * like `constructor` can't find an inherited key.
 */
const OUTPUT_BY_FORMAT = new Map(
  Object.entries({ ...TEXT_OUTPUT, ...IMAGE_OUTPUT }),
);

/**
 * Opens a saved transformation result (theory 2.4 §1.3.2). Shared by Self
 * and Admin: the caller has already passed authentication and RBAC and
 * decided whose file it is (`sub` for Self, the looked-up `userId` for
 * Admin).
 *
 * | Row                                                 | Answer               |
 * | --------------------------------------------------- | -------------------- |
 * | missing, or another user's                          | 404 `not_found`      |
 * | `not_requested`, `error`, or past the deadline      | 404 `not_found`      |
 * | `pending`                                           | 409 `file_not_ready` |
 * | `available`, but the object is missing or damaged   | 503, logged as error |
 * | `available`, but storage (or the database) is down  | 503                  |
 *
 * All 404s are the same, so the answer never tells that someone else's
 * item exists (IDOR).
 *
 * Every outcome is logged by `TransformationDownloadAuditInterceptor`. This
 * service only logs what that line can't say: the class of a database error
 * and the inconsistency event.
 */
@Injectable()
export class TransformationDownloadService {
  private readonly logger = new Logger(TransformationDownloadService.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
  ) {}

  /**
   * `itemId` must already be a valid UUID (the routes check it, 400). The
   * caller must send or destroy the stream, or the file handle leaks.
   */
  async open(ownerId: string, itemId: string): Promise<ConvertedFile> {
    const row = await this.findRow(ownerId, itemId);

    if (row?.storageStatus === TransformationStorageStatus.PENDING) {
      throw new ConflictException(
        apiError(ErrorCode.FILE_NOT_READY, 'The file is still being saved'),
      );
    }
    if (
      row?.storageStatus !== TransformationStorageStatus.AVAILABLE ||
      row.expired
    ) {
      throw new NotFoundException(
        apiError(ErrorCode.NOT_FOUND, 'Saved file not found'),
      );
    }

    // Before `read()`: throwing after it would leak the open stream.
    const output = OUTPUT_BY_FORMAT.get(row.targetFormat);
    if (!output) {
      throw new TransformationDownloadUnavailableError('unknown_format');
    }

    const result = await this.storage.read(row.key);
    if (result.status === 'not_found') {
      throw this.inconsistent(itemId, 'object_missing');
    }
    if (result.status === 'unavailable') {
      throw new TransformationDownloadUnavailableError('storage');
    }

    const { stream, size } = result;
    // `outputSize` becomes the `Content-Length`: with a shorter object the
    // client would wait for bytes that never come.
    if (size !== undefined && size !== row.outputSize) {
      stream.destroy();
      throw this.inconsistent(itemId, 'size_mismatch');
    }
    // The last moment a storage failure can still be a 503.
    if (!(await waitForStreamStart(stream))) {
      throw new TransformationDownloadUnavailableError('storage');
    }

    return { ...output, stream, size: row.outputSize };
  }

  /**
   * The owner is part of the query, not a check afterwards, so another
   * user's row is never even loaded. The deadline is compared with the
   * database clock, the one that set it, so all instances agree.
   */
  private async findRow(
    ownerId: string,
    itemId: string,
  ): Promise<DownloadRow | undefined> {
    try {
      const [row] = await this.transformationsRepository.query<DownloadRow[]>(
        `SELECT storage_status AS "storageStatus", stored_file_key AS "key",
                target_format AS "targetFormat", output_size AS "outputSize",
                stored_file_until <= now() AS "expired"
         FROM transformations
         WHERE id = $1 AND user_id = $2`,
        [itemId, ownerId],
      );
      return row;
    } catch (error) {
      // Only the name: the message may contain the SQL and its values.
      this.logger.error(
        `Transformation download lookup failed, transformationId=${itemId}, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
      throw new TransformationDownloadUnavailableError('database');
    }
  }

  /**
   * The inconsistency event of theory 2.4 §1.3.2: the row and storage
   * disagree, which no retry fixes. Separate from the audit line, because
   * it is about the data, not about who asked for it. Never the key.
   */
  private inconsistent(
    itemId: string,
    reason: 'object_missing' | 'size_mismatch',
  ): TransformationDownloadUnavailableError {
    this.logger.error(
      `Saved transformation is inconsistent, transformationId=${itemId}, reason=${reason}`,
    );
    return new TransformationDownloadUnavailableError(reason);
  }
}
