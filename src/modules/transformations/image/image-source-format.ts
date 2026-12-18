import { open } from 'node:fs/promises';

import {
  detectSignature,
  IMAGE_SIGNATURE_BYTES,
} from '@/core/images/image-signature';
import { TransformationErrors } from '../transformation-errors';
import type { TransformationUpload } from '../transformation-upload';
import { startsWithSvgRoot } from './svg-root';

/** The three formats an image may be converted from (2.2 §1.3.1). */
export type ImageSourceFormat = 'png' | 'jpeg' | 'svg';

/** The largest accepted file of each format, bytes (`TRANSFORMATION_IMAGE_*`). */
export type ImageInputLimits = Record<ImageSourceFormat, number>;

/** The part of `ReceivedUpload` this check needs. */
export interface ImageUpload {
  upload: Pick<
    TransformationUpload<string, void>,
    'extension' | 'mimetype' | 'size'
  >;
  inputPath: string;
}

const FORMAT_BY_EXTENSION: Record<string, ImageSourceFormat> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  svg: 'svg',
};

/** `image/jpg` is not a registered type, but some clients send it. */
const MIME_TYPES: Record<ImageSourceFormat, readonly string[]> = {
  png: ['image/png'],
  jpeg: ['image/jpeg', 'image/jpg'],
  svg: ['image/svg+xml'],
};

/**
 * MIME types that say "I don't know". They are accepted, as in 2.1: the
 * extension and the content still have to agree.
 *
 * `text/plain` is here because the multipart parser reports it for a file
 * part that has no `Content-Type` of its own (the default in RFC 7578 §4.4).
 */
const NEUTRAL_MIME_TYPES: readonly string[] = [
  '',
  'application/octet-stream',
  'text/plain',
];

/**
 * How much of an SVG is read to find its root element. The XML declaration
 * and the editor's comments before it are far shorter than this.
 */
export const SVG_HEAD_BYTES = 64 * 1024;

/**
 * Finds the source format of an uploaded image and checks it (2.2 plan,
 * task 3). The extension picks the format; everything else must agree.
 *
 * | Check, in this order                           | Error |
 * | ---------------------------------------------- | ----- |
 * | the extension is `.png/.jpg/.jpeg/.svg`        | 415   |
 * | the MIME names the same format or says nothing | 415   |
 * | the file fits its own format's limit           | 413   |
 * | the content starts like this format            | 415   |
 *
 * The cheap checks go first: the file is read only in the last one, and
 * only its beginning. A file that starts right but is broken further on
 * passes here and fails in the image library (**400**, tasks 5–7).
 */
export async function detectImageSourceFormat(
  { upload, inputPath }: ImageUpload,
  limits: ImageInputLimits,
): Promise<ImageSourceFormat> {
  const format = formatOfExtension(upload.extension);
  checkMimeType(format, upload.mimetype);

  const maxBytes = limits[format];
  if (upload.size > maxBytes) {
    throw TransformationErrors.payloadTooLarge(
      `The file must be at most ${maxBytes} bytes`,
    );
  }

  if (!(await contentMatches(format, inputPath))) {
    throw TransformationErrors.unsupportedMediaType(
      'The file content does not match its extension',
    );
  }
  return format;
}

function formatOfExtension(extension: string | null): ImageSourceFormat {
  // `hasOwn`: an extension like `constructor` must not find an inherited key.
  if (extension === null || !Object.hasOwn(FORMAT_BY_EXTENSION, extension)) {
    throw TransformationErrors.unsupportedMediaType(
      'The file must be .png, .jpg, .jpeg or .svg',
    );
  }
  return FORMAT_BY_EXTENSION[extension];
}

function checkMimeType(format: ImageSourceFormat, mimetype: string): void {
  // `image/svg+xml; charset=utf-8` → `image/svg+xml`
  const type = mimetype.split(';')[0].trim().toLowerCase();
  if (
    !NEUTRAL_MIME_TYPES.includes(type) &&
    !MIME_TYPES[format].includes(type)
  ) {
    throw TransformationErrors.unsupportedMediaType(
      'The file type does not match its extension',
    );
  }
}

async function contentMatches(
  format: ImageSourceFormat,
  inputPath: string,
): Promise<boolean> {
  if (format === 'svg') {
    const head = await readHead(inputPath, SVG_HEAD_BYTES);
    // Not strict UTF-8: the cut may split a character. Task 6 decodes the
    // whole file strictly.
    return startsWithSvgRoot(head.toString('utf8'));
  }
  const head = await readHead(inputPath, IMAGE_SIGNATURE_BYTES);
  return detectSignature(head) === format;
}

/** The first `length` bytes of the file, or all of it when it is shorter. */
async function readHead(inputPath: string, length: number): Promise<Buffer> {
  try {
    const file = await open(inputPath, 'r');
    try {
      const { buffer, bytesRead } = await file.read(
        Buffer.alloc(length),
        0,
        length,
        0,
      );
      return buffer.subarray(0, bytesRead);
    } finally {
      await file.close();
    }
  } catch {
    // Our temporary file can't be read: a server problem, not the client's.
    throw TransformationErrors.unavailable();
  }
}
