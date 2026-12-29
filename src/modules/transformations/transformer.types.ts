import type { Readable, Writable } from 'node:stream';

import { ErrorCode } from '../../core/http/api-error';
import type { TransformationType } from './transformation.types';

/**
 * The transformer contract (2.0, "The Transformer Interface", §1.3.1).
 *
 * One implementation per `source → target` direction, e.g. `csv → json`
 * (2.1) or `png → jpeg` (2.2). Every direction has the same shape, so the
 * common service and the registry never change when a pair is added
 * (2.0 scenario 3).
 *
 * A transformer only moves bytes from `input` to `output` with a library.
 * It knows nothing about JWT, HTTP, history, temporary paths or timeouts:
 * the common service does those steps for every pair (§1.3.2).
 */

/**
 * Safe codes a transformer may fail with. They go to
 * `transformations.error_code`, logs and the HTTP response, so they are
 * `task.md` codes, never a library message (Note 5 of the 2.0 plan).
 *
 * Timeouts (504) and an unavailable dependency (503) are not here: the
 * runner and the common service detect them, not the transformer.
 */
export const TransformerErrorCode = {
  /** The file is corrupted or its structure is invalid (400). */
  BAD_REQUEST: ErrorCode.BAD_REQUEST,
  /** The result would exceed the operation's limit (413). */
  PAYLOAD_TOO_LARGE: ErrorCode.PAYLOAD_TOO_LARGE,
  /** The contents are not the declared source format (415). */
  UNSUPPORTED_MEDIA_TYPE: ErrorCode.UNSUPPORTED_MEDIA_TYPE,
} as const;

export type TransformerErrorCode =
  (typeof TransformerErrorCode)[keyof typeof TransformerErrorCode];

/**
 * What one `transform` call ended with. The outcome names match
 * `TransformationStatus`, so the service can record it as is.
 *
 * - `success`: the full result was written to `output`. `contentType`,
 *   `extension` and `size` describe what was actually written; the service
 *   sends them to the client and saves `size` as `output_size`. An image
 *   (2.2) also reports its final `width` and `height`, for the audit log
 *   only (2.2 §1.5); a text direction (2.1) leaves them out.
 * - `error`: an expected failure with a safe code. Whatever was written to
 *   `output` is a partial result and is never returned (§1.4).
 */
export type TransformerResult =
  | {
      outcome: 'success';
      /** MIME type of the result, e.g. `application/json`. */
      contentType: string;
      /** File extension without the dot, e.g. `json`. */
      extension: string;
      /** Bytes written to `output`. */
      size: number;
      /** The result's width in pixels; images only. */
      width?: number;
      /** The result's height in pixels; images only. */
      height?: number;
    }
  | { outcome: 'error'; code: TransformerErrorCode };

/**
 * The operation's limits, passed to every `transform` call.
 *
 * The output stream already refuses bytes past `maxOutputBytes`, but only
 * once they are written. A transformer that builds its result in memory
 * (the text formats, 2.1) uses the number to stop earlier: a small input
 * can expand into gigabytes (e.g. CSV column names repeated per row in
 * JSON), and that must be a 413 before the memory is spent, not after.
 */
export interface TransformLimits {
  /** The result limit, bytes (→ 413 `payload_too_large`). */
  maxOutputBytes: number;
}

/**
 * What the app process needs to know about a direction: everything but the
 * code that converts. The registry stores these, and the common service
 * sends `modulePath` to the worker process, which loads the code there.
 *
 * A `Transformer` is a descriptor too, so a module whose libraries are
 * cheap and safe to load (the text formats, 2.1) registers its
 * transformers as they are. The image module (2.2) registers plain
 * descriptors instead, so the app never loads `sharp` itself: a library
 * that can't load then fails one request with 503 in the worker, not the
 * whole app at startup (2.2 §1.4).
 */
export interface TransformerDescriptor {
  /** Text formats (2.1) or images (2.2); saved as `transformations.type`. */
  readonly type: TransformationType;
  /** Source format, lower case, e.g. `csv`. The registry key with `target`. */
  readonly source: string;
  /** Target format, lower case, e.g. `json`. */
  readonly target: string;
  /**
   * The absolute path of the file that exports this direction's
   * `Transformer`; in that file, `__filename`. The transformer runs in a
   * worker process (task 8), and an object with methods can't be sent to
   * it, so the process loads this file and picks the export with the same
   * `source` and `target`.
   *
   * So the file must export the transformer as a plain object, built
   * without Nest DI, and must not import anything with side effects.
   */
  readonly modulePath: string;
}

/**
 * One direction's transformer.
 *
 * `TParams` are the operation's parameters (e.g. JPEG quality in 2.2),
 * already validated by the HTTP layer before `transform` is called.
 *
 * Expected problems (a corrupted file, a result over the limit) are
 * returned as `{ outcome: 'error' }`, not thrown. A thrown error is treated
 * as unexpected: the service records a neutral code and never shows its
 * message to the client.
 */
export interface Transformer<
  TParams = Record<string, never>,
> extends TransformerDescriptor {
  /**
   * Reads the whole `input`, writes the result to `output`, ends `output`
   * and resolves once it is finished. The caller opened both streams and
   * owns the temporary files: the transformer never deletes them.
   * A transformer that streams can ignore `limits`: `output` enforces them.
   */
  transform(
    input: Readable,
    params: TParams,
    output: Writable,
    limits: TransformLimits,
  ): Promise<TransformerResult>;
}
