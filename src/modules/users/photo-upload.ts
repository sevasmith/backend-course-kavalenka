import {
  BadRequestException,
  HttpException,
  PayloadTooLargeException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { MAX_UPLOAD_FILE_BYTES } from '@/core/http/multipart';

/** The one multipart part the photo upload accepts. */
export const PHOTO_FIELD_NAME = 'file';

/** The uploaded file as the client sent it, not yet checked as an image. */
export interface PhotoUpload {
  data: Buffer;
  /** The part's own `Content-Type`: the client's claim, checked later. */
  mimetype: string;
}

/**
 * The busboy limits hit by an extra part. `MULTIPART_LIMITS` allows one
 * file and no fields, so a second file, any text field or a second part
 * ends up here.
 */
const EXTRA_PART_ERRORS = new Set([
  'FST_FILES_LIMIT',
  'FST_FIELDS_LIMIT',
  'FST_PARTS_LIMIT',
]);

/**
 * Reads the body of `PUT /users/{userId}/photo` (1.5 §1.3.4): exactly one
 * file part named `file`, nothing else.
 *
 * - not `multipart/form-data` → 415;
 * - the file is over 5 MiB → 413, and reading stops there;
 * - no file, another part name, a second file, a text field, or a broken
 *   multipart body → 400.
 *
 * The bytes and the original file name never go into an error message.
 */
export async function readPhotoUpload(
  request: FastifyRequest,
): Promise<PhotoUpload> {
  if (!request.isMultipart()) {
    throw new UnsupportedMediaTypeException(
      apiError(
        ErrorCode.UNSUPPORTED_MEDIA_TYPE,
        'Content-Type must be multipart/form-data',
      ),
    );
  }

  let upload: PhotoUpload | undefined;
  try {
    // Every part must be read to the end before the next one (or the limit
    // error after it) can arrive, so the loop always calls `toBuffer()`.
    for await (const part of request.parts()) {
      if (part.type !== 'file' || part.fieldname !== PHOTO_FIELD_NAME) {
        throw wrongParts();
      }
      upload = { data: await part.toBuffer(), mimetype: part.mimetype };
    }
  } catch (error) {
    throw toUploadError(error);
  }

  if (!upload) {
    throw wrongParts();
  }
  return upload;
}

/** A multipart or busboy error as the API answer. */
function toUploadError(error: unknown): HttpException {
  if (error instanceof HttpException) {
    return error;
  }

  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'FST_REQ_FILE_TOO_LARGE') {
    return new PayloadTooLargeException(
      apiError(
        ErrorCode.PAYLOAD_TOO_LARGE,
        `The file must be at most ${MAX_UPLOAD_FILE_BYTES / 1024 / 1024} MiB`,
      ),
    );
  }
  if (typeof code === 'string' && EXTRA_PART_ERRORS.has(code)) {
    return wrongParts();
  }
  // Anything else comes from parsing the client's bytes: a missing
  // boundary, a body cut short, a `__proto__` field name.
  return new BadRequestException('Malformed multipart body');
}

function wrongParts(): BadRequestException {
  return new BadRequestException(
    `Send exactly one file in the "${PHOTO_FIELD_NAME}" field and nothing else`,
  );
}
