import { open, type FileHandle } from 'node:fs/promises';
import type { Readable } from 'node:stream';
import { performance } from 'node:perf_hooks';

import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import type { FastifyRequest } from 'fastify';
import { Repository } from 'typeorm';

import {
  apiError,
  defaultErrorCode,
  ErrorCode,
  isErrorCode,
} from '@/core/http/api-error';
import { Transformation } from './transformation.entity';
import { TransformationRunner } from './transformation-runner';
import {
  resultTooLarge,
  TransformationTempArea,
  type TempWorkspace,
} from './transformation-temp-area';
import {
  TransformationStatus,
  type TransformationType,
} from './transformation.types';
import {
  readTransformationUpload,
  type TransformationUpload,
  type TransformationUploadRules,
} from './transformation-upload';
import { TransformerRegistry } from './transformer.registry';
import { TransformerErrorCode } from './transformer.types';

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
 * 4. Run it off the main thread with the time limit, measure the duration.
 * 5. Record `success` or `error` in `transformations`.
 * 6. Only then return the file; if the record failed → 503, no file.
 * 7. Delete the temporary data in every outcome.
 */
@Injectable()
export class TransformationService {
  private readonly logger = new Logger(TransformationService.name);

  constructor(
    private readonly registry: TransformerRegistry,
    private readonly tempArea: TransformationTempArea,
    private readonly runner: TransformationRunner,
    @InjectRepository(Transformation)
    private readonly history: Repository<Transformation>,
  ) {}

  async transform<F extends string, P>(
    request: FastifyRequest,
    userId: string,
    operation: TransformationOperation<F, P>,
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
      const prepared = await operation.prepare({
        upload,
        inputPath: workspace.inputPath,
      });
      const transformer = this.registry.get(prepared.source, prepared.target);
      if (transformer.type !== operation.type) {
        throw unsupportedDirection();
      }

      const createdAt = new Date();
      const startedAt = performance.now();
      const outcome = await this.execute(workspace, operation.maxOutputBytes, {
        modulePath: transformer.modulePath,
        source: transformer.source,
        target: transformer.target,
        params: prepared.params,
      });
      const durationMs = Math.round(performance.now() - startedAt);
      // Not before `createdAt`, even if the wall clock moved back.
      const completedAt = new Date(Math.max(Date.now(), createdAt.getTime()));

      let record: Transformation;
      try {
        record = await this.history.save(
          this.history.create({
            userId,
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
          }),
        );
      } catch (error) {
        // An attempt that is not in the history is not returned (§1.3.2).
        if (outcome.status === TransformationStatus.SUCCESS) {
          await outcome.result.close().catch(() => undefined);
        }
        // Only the name: a failed query's message can hold its values.
        this.logger.error(
          `Transformation history write failed, name=${errorName(error)}`,
        );
        throw unavailable();
      }

      if (outcome.status === TransformationStatus.ERROR) {
        throw outcome.error;
      }

      // Hook for 2.4: with `prepared.save`, copy `workspace.outputPath`
      // under a server-made key for the background storage write here,
      // before the stream below takes over the workspace. It must not
      // delay sending the file.

      const file = outcome.result.createReadStream();
      file.once('close', () => void workspace.cleanup());
      handedOver = true;

      return {
        transformationId: record.id,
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
        return failed(transformerError(result.code, maxOutputBytes));
      }

      const { size } = await workspace.checkResult(maxOutputBytes);
      let handle: FileHandle;
      try {
        handle = await open(workspace.outputPath);
      } catch {
        return failed(unavailable());
      }
      return {
        status: TransformationStatus.SUCCESS,
        contentType: result.contentType,
        extension: result.extension,
        size,
        result: handle,
      };
    } catch (error) {
      // 504 from the runner, 413 from `checkResult`, a crashed
      // transformer (→ neutral 500), the app shutting down (503).
      return failed(error);
    }
  }
}

/** Disk problems while saving the upload are the server's, not the client's. */
async function writeInput(
  workspace: TempWorkspace,
  file: Readable,
): Promise<void> {
  try {
    await workspace.writeInput(file);
  } catch {
    throw unavailable();
  }
}

function failed(error: unknown): Outcome {
  return {
    status: TransformationStatus.ERROR,
    errorCode: safeCode(error),
    error,
  };
}

/**
 * The code saved in `error_code`: the `task.md` code the client gets, never
 * a message. Anything that is not an `HttpException` is a bug or a crash.
 */
function safeCode(error: unknown): ErrorCode {
  if (!(error instanceof HttpException)) {
    return ErrorCode.INTERNAL_ERROR;
  }
  const response = error.getResponse();
  const code =
    typeof response === 'object' ? (response as { code?: unknown }).code : null;
  return isErrorCode(code) ? code : defaultErrorCode(error.getStatus());
}

/** A transformer's expected failure as the client's error. */
function transformerError(
  code: TransformerErrorCode,
  maxOutputBytes: number,
): HttpException {
  switch (code) {
    case TransformerErrorCode.PAYLOAD_TOO_LARGE:
      return resultTooLarge(maxOutputBytes);
    case TransformerErrorCode.UNSUPPORTED_MEDIA_TYPE:
      return new UnsupportedMediaTypeException(
        apiError(code, 'The file content does not match its format'),
      );
    case TransformerErrorCode.BAD_REQUEST:
      return new BadRequestException(
        apiError(code, 'The file is corrupted or invalid'),
      );
  }
}

function unsupportedDirection(): UnsupportedMediaTypeException {
  return new UnsupportedMediaTypeException(
    apiError(
      ErrorCode.UNSUPPORTED_MEDIA_TYPE,
      'This transformation direction is not supported',
    ),
  );
}

function unavailable(): ServiceUnavailableException {
  return new ServiceUnavailableException(
    apiError(
      ErrorCode.SERVICE_UNAVAILABLE,
      'The transformation service is temporarily unavailable',
    ),
  );
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}
