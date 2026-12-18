import { StreamableFile } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import type { TransformedFile } from './transformation.service';

/**
 * Turns a finished transformation into the **200** download, the same for
 * `POST /api/convert` (2.1) and `POST /api/images/convert` (2.2).
 *
 * The headers are set here, only after a success, and not with `@Header()`:
 * Nest sets those before the handler runs, so a 400 or 413 JSON error would
 * go out as `image/png`.
 */
export function transformedFileResponse(
  reply: FastifyReply,
  result: TransformedFile,
): StreamableFile {
  reply
    // The browser must not guess another type (e.g. HTML) from the bytes.
    .header('X-Content-Type-Options', 'nosniff')
    // The result is the user's own data: no cache may keep a copy.
    .header('Cache-Control', 'no-store');

  // The file name is fixed by the server, never the client's original
  // name, so it can't carry a path or break the header.
  return new StreamableFile(result.file, {
    type: result.contentType,
    disposition: `attachment; filename="converted.${result.extension}"`,
    length: result.size,
  });
}
