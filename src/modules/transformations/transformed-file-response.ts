import type { Readable } from 'node:stream';

import { StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import type { TransformedFile } from './transformation.service';

/** The history id of the attempt, to find it in the history (2.4). */
export const TRANSFORMATION_ID_HEADER = 'X-Transformation-Id';
/** `not_requested`, `pending` or `error` (2.4). */
export const SAVE_STATUS_HEADER = 'X-Save-Status';

/** A converted file to send, fresh (2.1, 2.2) or saved (2.4). */
export interface ConvertedFile {
  stream: Readable;
  contentType: string;
  /** Without the dot, e.g. `json`; for the download name. */
  extension: string;
  /** Bytes. */
  size: number;
}

/**
 * The **200** download of a converted file, the same whether it was just
 * made or read from storage (2.4).
 *
 * The headers are set here, only after a success, and not with `@Header()`:
 * Nest sets those before the handler runs, so a 400 or 413 JSON error would
 * go out as `image/png`.
 */
export function convertedFileResponse(
  reply: FastifyReply,
  file: ConvertedFile,
): StreamableFile {
  reply
    // The browser must not guess another type (e.g. HTML) from the bytes.
    .header('X-Content-Type-Options', 'nosniff')
    // The result is the user's own data: no cache may keep a copy.
    .header('Cache-Control', 'no-store');

  // The file name is fixed by the server, never the client's original
  // name, so it can't carry a path or break the header.
  return new StreamableFile(file.stream, {
    type: file.contentType,
    disposition: `attachment; filename="converted.${file.extension}"`,
    length: file.size,
  });
}

/**
 * Turns a finished transformation into the **200** download, the same for
 * `POST /api/convert` (2.1) and `POST /api/images/convert` (2.2): the file
 * plus the two headers about this attempt.
 */
export function transformedFileResponse(
  reply: FastifyReply,
  result: TransformedFile,
): StreamableFile {
  const response = convertedFileResponse(reply, {
    stream: result.file,
    contentType: result.contentType,
    extension: result.extension,
    size: result.size,
  });
  reply
    // The history row of this attempt and what happened to `save` (2.4).
    // The final storage state is read from the history later.
    .header(TRANSFORMATION_ID_HEADER, result.transformationId)
    .header(SAVE_STATUS_HEADER, result.saveStatus);
  return response;
}
