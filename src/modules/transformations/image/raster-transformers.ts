import type { Readable, Writable } from 'node:stream';

import sharp, { type Metadata, type Sharp, type SharpOptions } from 'sharp';

import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import { ImageFormatError } from './image-format-error';
import { IMAGE_MAX_PIXELS, IMAGE_MAX_SIDE } from './image-limits';
import type { JpegParams } from './image-options';
import { convertImage, toJpeg, toPng } from './image-output';

/**
 * PNG → JPEG and JPEG → PNG (2.2, plan task 5).
 *
 * Plain objects, built without Nest DI: the worker thread `require`s
 * `modulePath` (this file) and picks the export whose `source` and `target`
 * match the job. So this file must stay free of side effects and of `@/`
 * alias imports.
 */

type RasterFormat = 'png' | 'jpeg';

const DECODER_OPTIONS: SharpOptions = {
  // A cut JPEG or a bad PNG checksum is an error, not a half-grey image.
  failOn: 'warning',
  // Refuses a "decompression bomb" (a tiny file that declares a huge
  // image) from its header, before memory for the pixels is taken.
  limitInputPixels: IMAGE_MAX_PIXELS,
};

export const pngToJpeg: Transformer<JpegParams> = {
  type: TransformationType.IMAGE,
  source: 'png',
  target: 'jpeg',
  modulePath: __filename,

  transform(
    input: Readable,
    params: JpegParams,
    output: Writable,
  ): Promise<TransformerResult> {
    return convertImage(input, output, 'jpeg', (data) =>
      reencode(data, 'png', (image) => toJpeg(image, params)),
    );
  },
};

export const jpegToPng: Transformer<unknown> = {
  type: TransformationType.IMAGE,
  source: 'jpeg',
  target: 'png',
  modulePath: __filename,

  transform(
    input: Readable,
    _params: unknown,
    output: Writable,
  ): Promise<TransformerResult> {
    return convertImage(input, output, 'png', (data) =>
      reencode(data, 'jpeg', toPng),
    );
  },
};

/**
 * Decodes the image, turns it the right way up and encodes it again.
 *
 * The result is a new file made from the pixels: sharp drops EXIF (with
 * GPS), XMP and comments unless `keepMetadata()` is called. That also drops
 * the EXIF orientation tag, so `autoOrient()` must apply it to the pixels.
 */
async function reencode(
  data: Buffer,
  source: RasterFormat,
  encode: (image: Sharp) => Sharp,
): Promise<Buffer> {
  checkHeader(
    await decode(() => sharp(data, DECODER_OPTIONS).metadata()),
    source,
  );

  const image = encode(sharp(data, DECODER_OPTIONS).autoOrient());
  // Broken data after a good header is found only here, when the pixels
  // are read.
  return decode(() => image.toBuffer());
}

/**
 * The checks that need only the header, so they run before any pixels are
 * decoded.
 */
function checkHeader(
  { format, width, height }: Metadata,
  source: RasterFormat,
): void {
  // Task 3 checked the signature already. This makes sure that nothing else
  // sharp can open (an SVG above all) is ever decoded by this path.
  if (format !== source) {
    throw new ImageFormatError('The image is not in the declared format');
  }
  // `limitInputPixels` alone lets a 10000 × 10 image through.
  if (width > IMAGE_MAX_SIDE || height > IMAGE_MAX_SIDE) {
    throw new ImageFormatError('The image is too wide or too tall');
  }
}

/** Runs sharp; its message is dropped, since it may describe the file. */
async function decode<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new ImageFormatError('The image is corrupted or too large');
  }
}
