import { Injectable, OnModuleInit } from '@nestjs/common';

import { TransformerRegistry } from '../transformer.registry';
import type { Transformer } from '../transformer.types';
import { jpegToPng, pngToJpeg } from './raster-transformers';
import { svgToJpeg, svgToPng } from './svg-transformers';

/** The four image directions, in the order of the §1.3.4 list. */
export const IMAGE_TRANSFORMERS: readonly Transformer<unknown>[] = [
  pngToJpeg,
  jpegToPng,
  svgToPng,
  svgToJpeg,
];

/**
 * Puts the four image directions (2.2) into the shared
 * `TransformerRegistry` at startup (plan task 9), like
 * `TextTransformersRegistrar` does for the text ones.
 *
 * A direction registered twice makes `register` throw, so the app fails to
 * start instead of silently keeping one of two transformers.
 */
@Injectable()
export class ImageTransformersRegistrar implements OnModuleInit {
  constructor(private readonly registry: TransformerRegistry) {}

  onModuleInit(): void {
    for (const transformer of IMAGE_TRANSFORMERS) {
      this.registry.register(transformer);
    }
  }
}
