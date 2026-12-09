import { Injectable, UnsupportedMediaTypeException } from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';
import type { TransformationType } from './transformation.types';
import type { Transformer } from './transformer.types';

/** One registered direction, e.g. `{ type: 'file', source: 'csv', target: 'json' }`. */
export interface TransformationDirection {
  type: TransformationType;
  source: string;
  target: string;
}

/**
 * All transformers of the app, one per `source → target` direction (2.0,
 * "Registry").
 *
 * The text (2.1) and image (2.2) modules register their transformers in
 * `onModuleInit`; the common service looks one up by the pair. So this
 * class knows no formats, and a new pair is added without touching it or
 * the pairs that already work (2.0 scenario 3).
 */
@Injectable()
export class TransformerRegistry {
  /** A `Map` keeps insertion order, so `list()` order is stable. */
  private readonly transformers = new Map<string, Transformer<unknown>>();

  /**
   * Adds a transformer. A second one for the same direction is a bug (2.0:
   * "exactly one transformer is registered for each direction"), so it
   * fails the startup instead of silently replacing the first one.
   */
  register(transformer: Transformer<unknown>): void {
    const key = directionKey(transformer.source, transformer.target);
    if (this.transformers.has(key)) {
      throw new Error(`Transformer "${key}" is already registered`);
    }
    this.transformers.set(key, transformer);
  }

  /**
   * The transformer of the pair. An unknown pair is a client error: the
   * direction is not supported, so **415** `unsupported_media_type`.
   * The message names no formats, so it does not echo the client's input.
   */
  get(source: string, target: string): Transformer<unknown> {
    const transformer = this.transformers.get(directionKey(source, target));
    if (!transformer) {
      throw new UnsupportedMediaTypeException(
        apiError(
          ErrorCode.UNSUPPORTED_MEDIA_TYPE,
          'This transformation direction is not supported',
        ),
      );
    }
    return transformer;
  }

  /**
   * The registered directions, in registration order. With `type`, only
   * that kind: `GET /api/convert/formats` lists `file` directions (2.1),
   * `GET /api/images/convert/formats` lists `image` ones (2.2).
   */
  list(type?: TransformationType): TransformationDirection[] {
    return [...this.transformers.values()]
      .filter((transformer) => type === undefined || transformer.type === type)
      .map(({ type: kind, source, target }) => ({
        type: kind,
        source,
        target,
      }));
  }
}

/** Formats are compared in lower case, so `CSV` and `csv` are one format. */
function directionKey(source: string, target: string): string {
  return `${source.toLowerCase()}->${target.toLowerCase()}`;
}
