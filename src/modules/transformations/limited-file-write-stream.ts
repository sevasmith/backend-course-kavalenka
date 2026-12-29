import { createWriteStream, type WriteStream } from 'node:fs';
import { Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

/** Only the app's own user may read the files. */
const FILE_MODE = 0o600;

/** The result went over the operation's limit (→ 413). */
export class ResultTooLargeError extends Error {
  constructor(readonly maxBytes: number) {
    super('The transformation result is over the limit');
    this.name = 'ResultTooLargeError';
  }
}

/**
 * A file write stream with a size limit. Plain Node code with no Nest or
 * `@/` alias imports: the worker process (task 8) opens it from a path, so
 * this file must load fast and without the app's module setup.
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
export function createPrivateWriteStream(filePath: string): WriteStream {
  return createWriteStream(filePath, { flags: 'wx', mode: FILE_MODE });
}
