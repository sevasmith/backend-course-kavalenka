import path from 'node:path';

import { Injectable, OnModuleInit } from '@nestjs/common';

import { TransformationType } from '../transformation.types';
import { TransformerRegistry } from '../transformer.registry';
import type { TransformerDescriptor } from '../transformer.types';

/**
 * The files with the image transformers, as paths only. They are never
 * imported here: both load `sharp`, and only the worker process may load
 * it (see `IMAGE_DIRECTIONS`). `.ts` under the tests, `.js` in `dist`, the
 * same way the runner finds `transformation-process`.
 */
const RASTER_TRANSFORMERS = path.join(
  __dirname,
  `raster-transformers${path.extname(__filename)}`,
);
const SVG_TRANSFORMERS = path.join(
  __dirname,
  `svg-transformers${path.extname(__filename)}`,
);

const image = (
  source: string,
  target: string,
  modulePath: string,
): TransformerDescriptor => ({
  type: TransformationType.IMAGE,
  source,
  target,
  modulePath,
});

/**
 * The four image directions. The order matters:
 * `GET /api/images/convert/formats` lists them as they are here (§1.3.4).
 *
 * Descriptors, not the transformers themselves: importing
 * `raster-transformers.ts` or `svg-transformers.ts` would load `sharp` in
 * the app process, and a `sharp` that can't load (no native binary for
 * this system) would then stop the whole app at startup. Here only the
 * worker process loads it, and answers 503 `service_unavailable` for that
 * one request (2.2 §1.4, plan task 12). A spec checks that each descriptor
 * matches an export of its file.
 */
export const IMAGE_DIRECTIONS: readonly TransformerDescriptor[] = [
  image('png', 'jpeg', RASTER_TRANSFORMERS),
  image('jpeg', 'png', RASTER_TRANSFORMERS),
  image('svg', 'png', SVG_TRANSFORMERS),
  image('svg', 'jpeg', SVG_TRANSFORMERS),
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
    for (const direction of IMAGE_DIRECTIONS) {
      this.registry.register(direction);
    }
  }
}
