import type { Readable, Writable } from 'node:stream';

import sharp, { type Sharp } from 'sharp';

import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import { DECODER_OPTIONS, decode } from './image-decoder';
import { ImageFormatError } from './image-format-error';
import type { JpegParams, SvgSizeParams } from './image-options';
import { convertImage, toJpeg, toPng } from './image-output';
import { sanitizeSvg } from './svg-safety';
import { layoutSvg } from './svg-size';

/**
 * SVG → PNG and SVG → JPEG (2.2, plan task 7).
 *
 * Plain objects for the worker process, like `raster-transformers.ts`: no
 * Nest DI, no side effects, no `@/` alias imports. Only the worker
 * process loads this file (it loads `sharp`); the app registers the
 * descriptors in `image-transformers.registrar.ts` and must never import it.
 */

export const svgToPng: Transformer<SvgSizeParams> = {
  type: TransformationType.IMAGE,
  source: 'svg',
  target: 'png',
  modulePath: __filename,

  transform(
    input: Readable,
    params: SvgSizeParams,
    output: Writable,
  ): Promise<TransformerResult> {
    return convertImage(input, output, 'png', async (data) => {
      const picture = await openSvg(data, params);
      return decode(() => toPng(picture).toBuffer({ resolveWithObject: true }));
    });
  },
};

export const svgToJpeg: Transformer<JpegParams & SvgSizeParams> = {
  type: TransformationType.IMAGE,
  source: 'svg',
  target: 'jpeg',
  modulePath: __filename,

  transform(
    input: Readable,
    params: JpegParams & SvgSizeParams,
    output: Writable,
  ): Promise<TransformerResult> {
    return convertImage(input, output, 'jpeg', async (data) => {
      const picture = await openSvg(data, params);
      return decode(() =>
        toJpeg(picture, params).toBuffer({ resolveWithObject: true }),
      );
    });
  },
};

/**
 * Cleans the SVG, sets its final size and opens it with sharp. Nothing is
 * drawn yet: sharp draws when `toBuffer()` is called, so every check here
 * comes before the heavy work.
 *
 * The size is written into the SVG, so the shapes are drawn at that size
 * and stay sharp; resizing a small picture afterwards would blur them.
 *
 * When the client's two sides have another aspect ratio, the SVG's own
 * `preserveAspectRatio` decides, as in a browser: by default the drawing
 * fits inside, centered, and the rest is empty (the background in a JPEG).
 * The docs don't define this case (Note 4 of the plan).
 */
async function openSvg(data: Buffer, wanted: SvgSizeParams): Promise<Sharp> {
  const svg = await sanitizeSvg(data);
  const root = svg.rootAttributes;
  const { width, height, viewBox } = layoutSvg(root, wanted);

  root.width = String(width);
  root.height = String(height);
  root.viewBox = viewBox;
  // CSS is stronger than the attributes: `svg { width: 9000px }` in the
  // file would win over our size without this.
  root.style =
    `${root.style ?? ''};` +
    `width:${width}px !important;height:${height}px !important`;

  const picture = sharp(svg.toBuffer(), DECODER_OPTIONS);
  // Ask sharp what it is going to draw. Broken CSS before ours could still
  // hide our size, and then the limits would not have been checked.
  const planned = await decode(() => picture.metadata());
  if (planned.width !== width || planned.height !== height) {
    throw new ImageFormatError('The SVG has a size that can not be set');
  }
  return picture;
}
