import type { Readable, Writable } from 'node:stream';

import sharp, { type Metadata, type Sharp } from 'sharp';

import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import { DECODER_OPTIONS, decode } from './image-decoder';
import { ImageFormatError } from './image-format-error';
import { IMAGE_MAX_SIDE } from './image-limits';
import type { JpegParams } from './image-options';
import { convertImage, toJpeg, toPng, type EncodedImage } from './image-output';

/**
 * PNG → JPEG and JPEG → PNG (2.2, plan task 5).
 *
 * Plain objects, built without Nest DI: the worker process `require`s
 * `modulePath` (this file) and picks the export whose `source` and `target`
 * match the job. So this file must stay free of side effects and of `@/`
 * alias imports. Only the worker process loads this file (it loads
 * `sharp`); the app registers the descriptors in
 * `image-transformers.registrar.ts` and must never import it.
 */

type RasterFormat = 'png' | 'jpeg';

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
): Promise<EncodedImage> {
  checkHeader(
    await decode(() => sharp(data, DECODER_OPTIONS).metadata()),
    source,
  );

  const image = encode(sharp(data, DECODER_OPTIONS).autoOrient());
  // Broken data after a good header is found only here, when the pixels
  // are read.
  return decode(() => image.toBuffer({ resolveWithObject: true }));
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
