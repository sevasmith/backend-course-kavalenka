import { Injectable, OnModuleInit } from '@nestjs/common';

import { TransformerRegistry } from '../transformer.registry';
import { TEXT_TRANSFORMERS } from './text-transformers';

/**
 * Puts the 12 text directions (2.1) into the shared `TransformerRegistry`
 * at startup (plan task 9). The same pattern as `TransformationsEraser`:
 * the registry knows no formats, and each part registers its own pieces in
 * `onModuleInit`.
 *
 * The transformers stay plain objects (the worker process loads them from a
 * file path); only this small class is a Nest provider.
 *
 * A duplicate direction makes `register` throw, and an error in
 * `onModuleInit` stops `app.init()`, so the app fails to start instead of
 * silently keeping one of two transformers (2.0: exactly one per direction).
 */
@Injectable()
export class TextTransformersRegistrar implements OnModuleInit {
  constructor(private readonly registry: TransformerRegistry) {}

  onModuleInit(): void {
    for (const transformer of TEXT_TRANSFORMERS) {
      this.registry.register(transformer);
    }
  }
}
