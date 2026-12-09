import { Transform, type Readable, type TransformCallback } from 'node:stream';

import type { MultipartFile } from '@fastify/multipart';
import {
  BadRequestException,
  HttpException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';

/** The multipart part that carries the file on every transformation route. */
export const TRANSFORMATION_FILE_FIELD = 'file';

/**
 * The longest accepted text field value, bytes. The fields of 2.1 and 2.2
 * are short (`save`, `targetFormat`, `quality`, `#RRGGBB`), so anything
 * longer is not a valid value and is cut by busboy → 400.
 */
export const MAX_TRANSFORMATION_FIELD_BYTES = 256;

/** What one transformation route accepts besides the file. */
export interface TransformationUploadRules<F extends string> {
  /** The largest accepted file, bytes; one byte more → 413. */
  maxFileBytes: number;
  /**
   * The text fields this operation allows, e.g. `['targetFormat', 'save']`.
   * Any other field → 400. Whether a field is required and which values
   * are valid is the operation's own check (2.1, 2.2), not the reader's.
   */
  fields: readonly F[];
}

/**
 * Where the file bytes go. The reader never keeps the file in memory: it
 * hands the stream to the caller (in practice: a file in the private
 * temporary area, task 7). The sink must read the stream to the end and may
 * return anything, e.g. the temporary file's handle.
 */
export type TransformationUploadSink<T> = (file: Readable) => Promise<T>;

/** The parsed request: the sink's result, the size and the client's claims. */
export interface TransformationUpload<F extends string, T> {
  /** What the sink returned. */
  file: T;
  /** Bytes received; never 0. */
  size: number;
  /** The part's `Content-Type`: the client's claim, checked later. */
  mimetype: string;
  /**
   * The lower-case extension of the original name (`data.CSV` → `csv`), or
   * `null` when there is none. Only this short token is kept: the original
   * name itself is never returned, logged or used as a path.
   */
  extension: string | null;
  /** The allowed text fields that were sent, as raw strings. */
  fields: Partial<Record<F, string>>;
}

/**
 * The busboy limits hit by an extra part (a second file, a field over the
 * allowed count): the request has the wrong parts → 400.
 */
const EXTRA_PART_ERRORS = new Set([
  'FST_FILES_LIMIT',
  'FST_FIELDS_LIMIT',
  'FST_PARTS_LIMIT',
]);

/** An extension we keep: letters and digits only, so it can't be a path. */
const EXTENSION_PATTERN = /\.([a-z0-9]{1,10})$/i;

/**
 * Reads the multipart body of a transformation route (2.0 §1.3.2 step 4):
 * exactly one non-empty file in the `file` part plus the operation's
 * allowed text fields, in any order.
 *
 * - not `multipart/form-data` → 415;
 * - the file is over `maxFileBytes` → 413 `payload_too_large`, and reading
 *   stops there;
 * - no file, an empty file, another part name, a second file, an unknown,
 *   repeated or too long field, or a broken body → 400.
 *
 * The guards (JWT, CSRF, `transformations@convert`) have already run when
 * the handler calls this, so a refused request is never parsed.
 *
 * Errors thrown by the sink itself (e.g. the temporary disk is full) are
 * rethrown unchanged: they are server problems, not the client's, and the
 * common service maps them (task 9).
 *
 * Cleanup belongs to the caller: whatever the sink wrote must be deleted in
 * a `finally`, also when this function throws after the file was received
 * (an empty file, a bad field after the file).
 */
export async function readTransformationUpload<F extends string, T>(
  request: FastifyRequest,
  rules: TransformationUploadRules<F>,
  sink: TransformationUploadSink<T>,
): Promise<TransformationUpload<F, T>> {
  if (!request.isMultipart()) {
    throw new UnsupportedMediaTypeException(
      apiError(
        ErrorCode.UNSUPPORTED_MEDIA_TYPE,
        'Content-Type must be multipart/form-data',
      ),
    );
  }

  const allowed = new Set<string>(rules.fields);
  const fields: Partial<Record<F, string>> = {};
  let upload: Omit<TransformationUpload<F, T>, 'fields'> | undefined;

  try {
    const parts = request.parts({
      limits: {
        fileSize: rules.maxFileBytes,
        files: 1,
        fields: allowed.size,
        parts: allowed.size + 1,
        fieldSize: MAX_TRANSFORMATION_FIELD_BYTES,
        fieldNameSize: 100,
        headerPairs: 20,
      },
      // A file over `fileSize` is an error (413), not silently cut short:
      // `throwFileSizeLimit` is already on for every route in
      // `registerMultipart`.
    });

    // Every part must be consumed before the next one arrives, so a file
    // part always goes to the sink before the loop continues.
    for await (const part of parts) {
      if (part.type === 'file') {
        if (part.fieldname !== TRANSFORMATION_FILE_FIELD || upload) {
          throw wrongParts();
        }
        upload = await receiveFile(part, rules.maxFileBytes, sink);
        continue;
      }

      const name = part.fieldname;
      if (
        !allowed.has(name) ||
        Object.hasOwn(fields, name) ||
        part.fieldnameTruncated ||
        part.valueTruncated ||
        // A part sent as `application/json` is parsed by the plugin: only
        // plain text values are accepted.
        typeof part.value !== 'string'
      ) {
        throw wrongParts();
      }
      fields[name as F] = part.value;
    }
  } catch (error) {
    throw toUploadError(error, rules.maxFileBytes);
  }

  if (!upload) {
    throw wrongParts();
  }
  return { ...upload, fields };
}

/**
 * Streams one file part into the sink, counting the bytes on the way.
 *
 * The source is connected with `pipe()`, not `pipeline()`: a failing sink
 * must not look like a broken upload. So a source problem (the size limit,
 * a body cut short) is noted here first, and only then passed on to the
 * sink by destroying its stream.
 */
async function receiveFile<F extends string, T>(
  part: MultipartFile,
  maxFileBytes: number,
  sink: TransformationUploadSink<T>,
): Promise<Omit<TransformationUpload<F, T>, 'fields'>> {
  const counter = new ByteCounter();
  let clientError: HttpException | undefined;

  const fail = (error: HttpException) => {
    clientError ??= error;
    counter.destroy(clientError);
  };
  part.file.once('limit', () => fail(tooLarge(maxFileBytes)));
  part.file.once('error', () => fail(malformed()));
  // Busboy may have parsed the whole part before this code runs (a small
  // body arrives in one chunk), so the events above can be in the past:
  // check the state they leave behind too.
  if (part.file.truncated) {
    fail(tooLarge(maxFileBytes));
  } else if (part.file.errored || part.file.destroyed) {
    fail(malformed());
  }
  part.file.pipe(counter);

  let result: T;
  try {
    result = await sink(counter);
  } catch (error) {
    // Let busboy read the rest of the part, so the request can still end.
    part.file.unpipe(counter);
    part.file.resume();
    if (clientError) {
      throw clientError;
    }
    throw new SinkFailure(error);
  }

  if (clientError) {
    throw clientError;
  }
  if (counter.bytes === 0) {
    throw new BadRequestException('The file must not be empty');
  }

  return {
    file: result,
    size: counter.bytes,
    mimetype: part.mimetype,
    extension: extensionOf(part.filename),
  };
}

/** Passes the bytes through unchanged and counts them. */
class ByteCounter extends Transform {
  bytes = 0;

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: TransformCallback,
  ): void {
    this.bytes += chunk.length;
    callback(null, chunk);
  }
}

/** Wraps a sink error, so `toUploadError` doesn't turn it into a 400. */
class SinkFailure extends Error {
  constructor(override readonly cause: unknown) {
    super('The upload sink failed');
  }
}

function extensionOf(filename: string): string | null {
  const match = EXTENSION_PATTERN.exec(filename);
  return match ? match[1].toLowerCase() : null;
}

/** A multipart or busboy error as the API answer. */
function toUploadError(error: unknown, maxFileBytes: number): unknown {
  if (error instanceof SinkFailure) {
    return error.cause;
  }
  if (error instanceof HttpException) {
    return error;
  }

  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE') {
    return tooLarge(maxFileBytes);
  }
  if (typeof code === 'string' && EXTRA_PART_ERRORS.has(code)) {
    return wrongParts();
  }
  // Anything else comes from parsing the client's bytes: a missing
  // boundary, a body cut short, a `__proto__` field name.
  return malformed();
}

function tooLarge(maxFileBytes: number): PayloadTooLargeException {
  return new PayloadTooLargeException(
    apiError(
      ErrorCode.PAYLOAD_TOO_LARGE,
      `The file must be at most ${maxFileBytes} bytes`,
    ),
  );
}

function malformed(): BadRequestException {
  return new BadRequestException('Malformed multipart body');
}

function wrongParts(): BadRequestException {
  return new BadRequestException(
    `Send exactly one file in the "${TRANSFORMATION_FILE_FIELD}" field and only the allowed fields`,
  );
}
