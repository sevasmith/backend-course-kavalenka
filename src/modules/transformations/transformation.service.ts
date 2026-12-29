import { open, type FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';

import { Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { FastifyRequest } from 'fastify';
import { Repository } from 'typeorm';

import type { ErrorCode } from '@/core/http/api-error';
import { User } from '@/modules/users/user.entity';
import { UserStatus } from '@/modules/users/user.types';
import {
  TransformationAuditLogger,
  type TransformationAttempt,
} from './transformation-audit.logger';
import { TransformationStorageAuditLogger } from './transformation-storage-audit.logger';
import { Transformation } from './transformation.entity';
import {
  errorCodeOf,
  TransformationErrors,
  transformerFailure,
} from './transformation-errors';
import { TransformationPendingArea } from './transformation-pending-area';
import { TransformationRunner } from './transformation-runner';
import {
  TransformationTempArea,
  type TempWorkspace,
} from './transformation-temp-area';
import {
  TransformationStatus,
  TransformationStorageErrorCode,
  TransformationStorageStatus,
  type TransformationSaveStatus,
  type TransformationType,
} from './transformation.types';
import {
  readTransformationUpload,
  type TransformationUpload,
  type TransformationUploadRules,
} from './transformation-upload';
import { TransformerRegistry } from './transformer.registry';
import { generateSavedResultKey } from './saved-result-key';

/** What an operation sees after the upload was read (§1.3.2 step 4). */
export interface ReceivedUpload<F extends string> {
  /** Size, MIME, extension and the raw text fields. */
  upload: TransformationUpload<F, void>;
  /**
   * The upload in the private temporary area, for a check that needs the
   * bytes (e.g. the image signature in 2.2). Never logged or returned.
   */
  inputPath: string;
}

/** The operation's decision: which direction to run and with what. */
export interface PreparedTransformation<P> {
  /** The detected source format, e.g. `csv`. */
  source: string;
  /** The requested target format, e.g. `json`. */
  target: string;
  /** The validated parameters, passed to the transformer as they are. */
  params: P;
  /** `save=true`: keep a copy in storage (2.4). */
  save: boolean;
}

/**
 * The part of one endpoint (2.1, 2.2) the common flow can't know: its
 * limits, its fields and how it detects the source format.
 */
export interface TransformationOperation<F extends string, P> {
  /** Only directions of this type may run through this endpoint. */
  type: TransformationType;
  /** Input limit and allowed text fields (task 6). */
  upload: TransformationUploadRules<F>;
  /** Result limit, bytes (→ 413). */
  maxOutputBytes: number;
  /**
   * Validates the fields and detects the source format (§1.3.2 steps 4–5).
   * Throws 400 for a bad field and 415 for an unsupported or mismatched
   * format. Runs before the library, so a refusal here is not recorded.
   */
  prepare(
    received: ReceivedUpload<F>,
  ): PreparedTransformation<P> | Promise<PreparedTransformation<P>>;
}

/** A successful transformation, ready to send. */
export interface TransformedFile {
  /** The history row of this attempt. */
  transformationId: string;
  /**
   * What happened to the `save` request (2.4): `not_requested` without
   * `save=true`, `pending` when the copy waits for the background write,
   * `error` when the copy could not be made.
   */
  saveStatus: TransformationSaveStatus;
  contentType: string;
  /** Without the dot, e.g. `json`; for the download name. */
  extension: string;
  size: number;
  /**
   * The complete result. The temporary files are deleted when this stream
   * closes (fully sent or aborted), so the caller must send or destroy it.
   */
  file: Readable;
}

/** How the library part of the attempt ended. */
type Outcome =
  | {
      status: typeof TransformationStatus.SUCCESS;
      contentType: string;
      extension: string;
      size: number;
      /** Final pixels of an image, for the audit log only. */
      width?: number;
      height?: number;
      /** The result file, opened before the history write. */
      result: FileHandle;
    }
  | {
      status: typeof TransformationStatus.ERROR;
      errorCode: ErrorCode;
      /** What the client gets, thrown after the history write. */
      error: unknown;
    };

/**
 * The common transformation flow (2.0 §1.3.2, steps 4–9), the same for
 * every direction. The guards (steps 1–3) have already run.
 *
 * 1. Read the upload into a fresh temporary workspace.
 * 2. Let the operation validate it and detect the source format.
 * 3. Pick the transformer of the pair (unknown → 415).
 * 4. Run it in its own process with the time limit, measure the duration.
 * 5. Record `success` or `error` in `transformations`.
 * 6. Only then return the file; if the record failed → 503, no file. If
 *    the user stopped being `active` meanwhile → 401, no record, no file.
 * 7. Delete the temporary data in every outcome.
 * 8. Write one audit line per attempt, whatever the outcome (§1.5); an
 *    image success also logs its final width and height (2.2 §1.5).
 *
 * With `save=true` (2.4), a success also puts a copy of the result in the
 * waiting area under a new random key before step 5, and the same insert
 * records `pending` with that key. Object storage is not called here: the
 * background save worker writes the copy later, so storage being down
 * never fails or delays the response.
 */
@Injectable()
export class TransformationService {
  private readonly logger = new Logger(TransformationService.name);

  constructor(
    private readonly registry: TransformerRegistry,
    private readonly tempArea: TransformationTempArea,
    private readonly pendingArea: TransformationPendingArea,
    private readonly runner: TransformationRunner,
    @InjectRepository(Transformation)
    private readonly history: Repository<Transformation>,
    private readonly audit: TransformationAuditLogger,
    private readonly storageAudit: TransformationStorageAuditLogger,
  ) {}

  async transform<F extends string, P>(
    request: FastifyRequest,
    userId: string,
    operation: TransformationOperation<F, P>,
  ): Promise<TransformedFile> {
    // Filled in as the attempt goes, so a failure at any step is logged
    // with what was known by then.
    const attempt: AttemptSoFar = { userId, type: operation.type };
    const startedAt = performance.now();
    try {
      const file = await this.run(request, operation, attempt);
      this.audit.attempt({
        ...attempt,
        transformationId: file.transformationId,
        outputSize: file.size,
        result: TransformationStatus.SUCCESS,
        durationMs: attempt.durationMs ?? elapsedMs(startedAt),
      });
      return file;
    } catch (error) {
      this.audit.attempt({
        ...attempt,
        result: TransformationStatus.ERROR,
        // The code the client gets: never the library's message or stack.
        errorCode: errorCodeOf(error),
        durationMs: attempt.durationMs ?? elapsedMs(startedAt),
      });
      throw error;
    }
  }

  private async run<F extends string, P>(
    request: FastifyRequest,
    operation: TransformationOperation<F, P>,
    attempt: AttemptSoFar,
  ): Promise<TransformedFile> {
    const workspace = await this.tempArea.createWorkspace();
    // Becomes true once the result stream owns the workspace; until then
    // the `finally` below deletes it.
    let handedOver = false;

    try {
      const upload = await readTransformationUpload(
        request,
        operation.upload,
        (file) => writeInput(workspace, file),
      );
      attempt.inputSize = upload.size;
      const prepared = await operation.prepare({
        upload,
        inputPath: workspace.inputPath,
      });
      const transformer = this.registry.get(prepared.source, prepared.target);
      if (transformer.type !== operation.type) {
        throw TransformationErrors.unsupportedDirection();
      }
      // The registered names, not the client's text.
      attempt.sourceFormat = transformer.source;
      attempt.targetFormat = transformer.target;

      const createdAt = new Date();
      const startedAt = performance.now();
      const outcome = await this.execute(workspace, operation.maxOutputBytes, {
        modulePath: transformer.modulePath,
        source: transformer.source,
        target: transformer.target,
        params: prepared.params,
      });
      const durationMs = elapsedMs(startedAt);
      // For a run attempt the log has the same duration as the history.
      attempt.durationMs = durationMs;
      // Not before `createdAt`, even if the wall clock moved back.
      const completedAt = new Date(Math.max(Date.now(), createdAt.getTime()));

      // Before the insert, so the row is born with its key (2.4). Only a
      // success has a result to save; a failed attempt stays
      // `not_requested` even with `save=true`.
      const saving =
        prepared.save && outcome.status === TransformationStatus.SUCCESS
          ? await this.putSaveCopy(workspace.outputPath)
          : NOT_REQUESTED;

      // An attempt that is not in the history is not returned (§1.3.2),
      // and nobody needs its waiting copy. If this delete fails, the save
      // worker removes the copy later as an orphan.
      const discard = async (): Promise<void> => {
        if (outcome.status === TransformationStatus.SUCCESS) {
          await outcome.result.close().catch(() => undefined);
        }
        if (saving.key !== null) {
          await this.pendingArea.delete(saving.key);
        }
      };

      let record: Transformation | null;
      try {
        record = await this.record(
          this.history.create({
            userId: attempt.userId,
            type: transformer.type,
            sourceFormat: transformer.source,
            targetFormat: transformer.target,
            status: outcome.status,
            inputSize: upload.size,
            outputSize:
              outcome.status === TransformationStatus.SUCCESS
                ? outcome.size
                : null,
            durationMs,
            errorCode:
              outcome.status === TransformationStatus.ERROR
                ? outcome.errorCode
                : null,
            createdAt,
            completedAt,
            storageStatus: saving.status,
            storedFileKey: saving.key,
            storageErrorCode: saving.errorCode,
          }),
        );
      } catch (error) {
        await discard();
        // Only the name: a failed query's message can hold its values.
        this.logger.error(
          `Transformation history write failed, name=${errorName(error)}`,
        );
        throw TransformationErrors.unavailable();
      }
      if (record === null) {
        await discard();
        throw TransformationErrors.invalidSession();
      }

      attempt.transformationId = record.id;

      if (outcome.status === TransformationStatus.ERROR) {
        throw outcome.error;
      }
      // This result never reaches the save worker, which logs all the
      // others. Only now, because the line needs the row's id.
      if (saving.status === TransformationStorageStatus.ERROR) {
        this.storageAudit.record({
          action: 'save',
          userId: attempt.userId,
          transformationId: record.id,
          size: outcome.size,
          result: 'error',
          reason: saving.errorCode,
          durationMs: saving.durationMs,
        });
      }
      // Logged, not stored: `transformations` has no columns for them.
      attempt.width = outcome.width;
      attempt.height = outcome.height;

      const file = outcome.result.createReadStream();
      file.once('close', () => void workspace.cleanup());
      handedOver = true;

      return {
        transformationId: record.id,
        saveStatus: saving.status,
        contentType: outcome.contentType,
        extension: outcome.extension,
        size: outcome.size,
        file,
      };
    } finally {
      if (!handedOver) {
        await workspace.cleanup();
      }
    }
  }

  /**
   * Inserts the history row, or returns `null` if the user is no longer
   * `active`.
   *
   * The guard checked the status before the upload, but the user may be
   * deleted while the transformation runs. A row inserted after the eraser
   * finished (1.6) would never be erased, and neither would its saved file.
   *
   * `FOR SHARE` on the user row closes the gap: accepting a deletion
   * updates that row, so it waits for this insert and the eraser then sees
   * the new row, or it goes first and this reads `deleting`. Parallel
   * transformations of one user don't block each other.
   */
  private record(row: Transformation): Promise<Transformation | null> {
    return this.history.manager.transaction(async (manager) => {
      const user = await manager.findOne(User, {
        select: { id: true, status: true },
        where: { id: row.userId },
        lock: { mode: 'pessimistic_read' },
      });
      return user?.status === UserStatus.ACTIVE ? manager.save(row) : null;
    });
  }

  /**
   * Puts a copy of the result in the waiting area under a new key (2.4).
   * Never throws: a failed copy only means the result is not saved, and
   * the client still gets the file (**200**) with `X-Save-Status: error`.
   */
  private async putSaveCopy(outputPath: string): Promise<SaveRequest> {
    const key = generateSavedResultKey();
    const startedAt = performance.now();
    try {
      await this.pendingArea.put(key, outputPath);
      return {
        status: TransformationStorageStatus.PENDING,
        key,
        errorCode: null,
      };
    } catch (error) {
      // The system code (e.g. `ENOSPC`) is the one thing the audit line
      // can't say. Only the code: the error message holds the path.
      const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
      this.logger.warn(`Transformation save copy failed, code=${code}`);
      return {
        status: TransformationStorageStatus.ERROR,
        key: null,
        errorCode: TransformationStorageErrorCode.COPY_FAILED,
        durationMs: elapsedMs(startedAt),
      };
    }
  }

  /**
   * Runs the transformer and checks its result. Never throws: every
   * failure becomes an `error` outcome with a safe code, so it is recorded
   * before the client gets it.
   */
  private async execute(
    workspace: TempWorkspace,
    maxOutputBytes: number,
    direction: {
      modulePath: string;
      source: string;
      target: string;
      params: unknown;
    },
  ): Promise<Outcome> {
    try {
      const result = await this.runner.run({
        ...direction,
        inputPath: workspace.inputPath,
        outputPath: workspace.outputPath,
        maxOutputBytes,
      });
      if (result.outcome === 'error') {
        return failed(transformerFailure(result.code, maxOutputBytes));
      }

      const { size } = await workspace.checkResult(maxOutputBytes);
      let handle: FileHandle;
      try {
        handle = await open(workspace.outputPath);
      } catch {
        return failed(TransformationErrors.unavailable());
      }
      return {
        status: TransformationStatus.SUCCESS,
        contentType: result.contentType,
        extension: result.extension,
        size,
        width: pixels(result.width),
        height: pixels(result.height),
        result: handle,
      };
    } catch (error) {
      // 504 or 413 (the heap limit) from the runner, 413 from `checkResult`,
      // a crashed transformer (→ neutral 500), a library that can't load,
      // too many waiting jobs or the app shutting down (503).
      return failed(error);
    }
  }
}

/**
 * The storage fields of the new history row. Their combinations match
 * `CHK_transformations_storage_state`.
 */
type SaveRequest =
  | {
      status: typeof TransformationStorageStatus.NOT_REQUESTED;
      key: null;
      errorCode: null;
    }
  | {
      status: typeof TransformationStorageStatus.PENDING;
      key: string;
      errorCode: null;
    }
  | {
      status: typeof TransformationStorageStatus.ERROR;
      key: null;
      errorCode: TransformationStorageErrorCode;
      /** Of the failed copy; for the audit log, not stored. */
      durationMs: number;
    };

const NOT_REQUESTED: SaveRequest = {
  status: TransformationStorageStatus.NOT_REQUESTED,
  key: null,
  errorCode: null,
};

/** What the audit line knows before the attempt has ended. */
type AttemptSoFar = Omit<
  TransformationAttempt,
  'result' | 'errorCode' | 'durationMs'
> & { durationMs?: number };

function elapsedMs(startedAt: number): number {
  return Math.round(performance.now() - startedAt);
}

/** Disk problems while saving the upload are the server's, not the client's. */
async function writeInput(
  workspace: TempWorkspace,
  file: Readable,
): Promise<void> {
  try {
    await workspace.writeInput(file);
  } catch {
    throw TransformationErrors.unavailable();
  }
}

function failed(error: unknown): Outcome {
  return {
    status: TransformationStatus.ERROR,
    errorCode: errorCodeOf(error),
    error,
  };
}

/**
 * A side of the result as the transformer reported it, if it is a real
 * one. The value came from another process as JSON, and only a number may
 * reach the log line.
 */
function pixels(value: unknown): number | undefined {
  return Number.isSafeInteger(value) && (value as number) > 0
    ? (value as number)
    : undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
