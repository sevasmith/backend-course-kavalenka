import { randomUUID } from 'node:crypto';
import { createWriteStream, type WriteStream } from 'node:fs';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { finished, pipeline } from 'node:stream/promises';
import { type Readable, Writable } from 'node:stream';

import {
  Injectable,
  Logger,
  OnModuleInit,
  PayloadTooLargeException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';

/** Only the app's own user may open the folders and files. */
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;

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

/** The result went over the operation's limit (→ 413). */
export class ResultTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super('The transformation result is over the limit');
    this.name = 'ResultTooLargeError';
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

/**
 * A file write stream with a size limit. Plain Node code with no Nest
 * dependency, so the worker thread (task 8) can open it from a path too.
 *
 * The chunk that would cross the limit is not written: the stream fails
 * with `ResultTooLargeError` and `limitExceeded` turns `true`, so the
 * caller can tell "too large" from any other write error.
 */
export class LimitedFileWriteStream extends Writable {
  /** Bytes accepted so far. */
  bytes = 0;
  limitExceeded = false;

  private readonly file: WriteStream;

  constructor(
    filePath: string,
    private readonly maxBytes: number,
  ) {
    super();
    this.file = createPrivateWriteStream(filePath);
    // An open or disk error of the file is this stream's error too.
    this.file.on('error', (error) => this.destroy(error));
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    if (this.bytes + chunk.length > this.maxBytes) {
      this.limitExceeded = true;
      callback(new ResultTooLargeError(this.maxBytes));
      return;
    }
    this.bytes += chunk.length;
    this.file.write(chunk, callback);
  }

  /** Finishes only once the bytes are really on disk and the file is closed. */
  override _final(callback: (error?: Error | null) => void): void {
    this.file.end();
    finished(this.file).then(() => callback(), callback);
  }

  override _destroy(
    error: Error | null,
    callback: (error?: Error | null) => void,
  ): void {
    this.file.destroy();
    callback(error);
  }
}

/**
 * `wx`: fail instead of overwriting, in case a name is ever reused.
 * `0o600`: only the app's user can read the file.
 */
function createPrivateWriteStream(filePath: string): WriteStream {
  return createWriteStream(filePath, { flags: 'wx', mode: FILE_MODE });
}
