import type { Readable, Writable } from 'node:stream';
import { buffer } from 'node:stream/consumers';
import { finished } from 'node:stream/promises';

import type { OutputInfo, Sharp } from 'sharp';

import { ResultTooLargeError } from '../limited-file-write-stream';
import {
  TransformerErrorCode,
  type TransformerResult,
} from '../transformer.types';
import { ImageFormatError } from './image-format-error';
import type { ImageTargetFormat, JpegParams } from './image-options';

/**
 * The second half of every image direction (2.2): encode the pixels and
 * write the file. How the pixels are made depends on the source (decoded
 * from PNG/JPEG here, drawn from SVG in task 7), so it is passed in.
 *
 * Imports stay relative and free of side effects (`image-options` is a
 * type-only import): this runs in a worker process.
 */

/**
 * What the client gets per target format. The service sends `contentType`
 * as is and names the file `converted.<extension>`.
 */
export const IMAGE_OUTPUT: Record<
  ImageTargetFormat,
  { contentType: string; extension: string }
> = {
  png: { contentType: 'image/png', extension: 'png' },
  jpeg: { contentType: 'image/jpeg', extension: 'jpeg' },
};

/**
 * JPEG has no transparency, so `background` is put under the image first.
 * Without `flatten` transparent pixels would become black.
 *
 * `pipelineColourspace('srgb')` comes with it: a greyscale PNG would
 * otherwise be flattened in greyscale and a red background would turn
 * white.
 */
export function toJpeg(
  image: Sharp,
  { quality, background }: JpegParams,
): Sharp {
  return image
    .pipelineColourspace('srgb')
    .flatten({ background })
    .jpeg({ quality });
}

/** PNG keeps the alpha channel and has no options. */
export function toPng(image: Sharp): Sharp {
  return image.png();
}

/**
 * The encoded result and what sharp says about it: what
 * `toBuffer({ resolveWithObject: true })` returns.
 */
export interface EncodedImage {
  data: Buffer;
  info: OutputInfo;
}

/**
 * Runs one conversion: reads `input`, calls `convert` for the encoded
 * bytes and writes them to `output`. A success reports the final width and
 * height as sharp encoded them, for the audit log (2.2 §1.5).
 *
 * Outcomes:
 * - `ImageFormatError` from `convert` → `error` with its safe code, and
 *   nothing is written;
 * - a result over the limit → `payload_too_large`: `output`
 *   (`LimitedFileWriteStream`) refuses it. Building it in memory first is
 *   safe, because the pixel limit bounds its size;
 * - anything else (a bug, a disk error) is thrown.
 */
export async function convertImage(
  input: Readable,
  output: Writable,
  target: ImageTargetFormat,
  convert: (data: Buffer) => Promise<EncodedImage>,
): Promise<TransformerResult> {
  const data = await buffer(input);

  let result: EncodedImage;
  try {
    result = await convert(data);
  } catch (error) {
    if (error instanceof ImageFormatError) {
      return { outcome: 'error', code: error.code };
    }
    throw error;
  }

  try {
    output.end(result.data);
    // Resolves once the bytes are flushed, so `success` means a complete
    // file.
    await finished(output);
  } catch (error) {
    if (error instanceof ResultTooLargeError) {
      return {
        outcome: 'error',
        code: TransformerErrorCode.PAYLOAD_TOO_LARGE,
      };
    }
    throw error;
  }
  return {
    outcome: 'success',
    ...IMAGE_OUTPUT[target],
    size: result.data.length,
    width: result.info.width,
    height: result.info.height,
  };
}
