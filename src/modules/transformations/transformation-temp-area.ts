import { randomUUID } from 'node:crypto';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import type { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import {
  Injectable,
  Logger,
  OnModuleInit,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import {
  createPrivateWriteStream,
  LimitedFileWriteStream,
} from './limited-file-write-stream';

/** Only the app's own user may open the folders. */
const DIR_MODE = 0o700;

/**
 * The private temporary area of the transformation core (2.0 §1.3.4).
 *
 * Every attempt gets its own folder with a server-made random name,
 * `<TRANSFORMATION_TMP_DIR>/<uuid>/`, holding two files with fixed names:
 * `input` (the upload) and `output` (the result). The original file name
 * is never part of a path. Deleting the attempt's folder removes everything
 * it wrote, whatever stage it stopped at.
 *
 * The folder is not served by `@fastify/static` and never overlaps the
 * local storage (checked by the config validation).
 */
@Injectable()
export class TransformationTempArea implements OnModuleInit {
  private readonly logger = new Logger(TransformationTempArea.name);
  private readonly root: string;

  constructor(config: ConfigService) {
    this.root = path.resolve(config.get('TRANSFORMATION_TMP_DIR'));
  }

  /** Creates the root folder at startup; the app doesn't start without it. */
  async onModuleInit(): Promise<void> {
    await mkdir(this.root, { recursive: true, mode: DIR_MODE });
  }

  /**
   * A new, empty folder for one attempt. The root is not created here
   * (no `recursive`): if it disappeared, the temporary area is broken and
   * the attempt fails with 503 instead of writing into a folder nobody
   * cleans.
   */
  async createWorkspace(): Promise<TempWorkspace> {
    const dir = path.join(this.root, randomUUID());
    try {
      await mkdir(dir, { mode: DIR_MODE });
    } catch {
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'The transformation service is temporarily unavailable',
        ),
      );
    }
    return new TempWorkspace(dir, this.logger);
  }
}

/**
 * The temporary files of one attempt. The common service (task 9) creates
 * it before reading the upload and calls `cleanup()` in a `finally`, so the
 * files are gone after success, error and timeout alike.
 *
 * The paths are internal: they never go to the client, the history or the
 * logs (2.0 §1.5).
 */
export class TempWorkspace {
  readonly inputPath: string;
  readonly outputPath: string;

  constructor(
    private readonly dir: string,
    private readonly logger: Logger,
  ) {
    this.inputPath = path.join(dir, 'input');
    this.outputPath = path.join(dir, 'output');
  }

  /**
   * Writes the upload to `input`. Fits as the sink of
   * `readTransformationUpload` (task 6), which already enforces the input
   * limit. Rejects if the stream fails or the disk write fails.
   */
  async writeInput(file: Readable): Promise<void> {
    await pipeline(file, createPrivateWriteStream(this.inputPath));
  }

  /**
   * A stream to write the result to `output`. It fails with
   * `ResultTooLargeError` as soon as more than `maxBytes` would be written,
   * so a runaway result never fills the disk.
   */
  openOutput(maxBytes: number): LimitedFileWriteStream {
    return new LimitedFileWriteStream(this.outputPath, maxBytes);
  }

  /**
   * Called after the transformer reported success and before any response
   * starts: checks that `output` exists and is within `maxBytes`, and
   * returns its real size.
   *
   * Over the limit → 413. A missing file means the transformer reported
   * success without a result: a bug, so a plain `Error` (→ neutral 500).
   */
  async checkResult(maxBytes: number): Promise<{ size: number }> {
    const { size } = await stat(this.outputPath);
    if (size > maxBytes) {
      throw resultTooLarge(maxBytes);
    }
    return { size };
  }

  /**
   * Deletes the attempt's folder and everything in it. Safe to call more
   * than once and never throws: a cleanup problem must not replace the
   * attempt's real outcome. A failure is logged without the path.
   */
  async cleanup(): Promise<void> {
    try {
      await rm(this.dir, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? 'unknown';
      this.logger.warn(`Temporary transformation cleanup failed, code=${code}`);
    }
  }
}

/** The 413 the client gets for a result over the limit. */
export function resultTooLarge(maxBytes: number): PayloadTooLargeException {
  return new PayloadTooLargeException(
    apiError(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `The result must be at most ${maxBytes} bytes`,
    ),
  );
}
