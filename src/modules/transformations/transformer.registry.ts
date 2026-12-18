import { Injectable } from '@nestjs/common';

import { TransformationErrors } from './transformation-errors';
import type { TransformationType } from './transformation.types';
import type { TransformerDescriptor } from './transformer.types';

/** One registered direction, e.g. `{ type: 'file', source: 'csv', target: 'json' }`. */
export interface TransformationDirection {
  type: TransformationType;
  source: string;
  target: string;
}

/**
 * One source format and the formats it converts to, as the `formats`
 * endpoints return it (2.1 §1.3.3), e.g. `{ source: 'csv', target: ['json'] }`.
 */
export interface TransformationFormats {
  source: string;
  target: string[];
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
  private readonly transformers = new Map<string, TransformerDescriptor>();

  /**
   * Adds a direction: a `Transformer` or only its descriptor (the code runs
   * in the worker process anyway). A second one for the same direction is a
   * bug (2.0: "exactly one transformer is registered for each direction"),
   * so it fails the startup instead of silently replacing the first one.
   */
  register(transformer: TransformerDescriptor): void {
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
  get(source: string, target: string): TransformerDescriptor {
    const transformer = this.transformers.get(directionKey(source, target));
    if (!transformer) {
      throw TransformationErrors.unsupportedDirection();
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

  /**
   * The directions of one type grouped by source, for
   * `GET /api/convert/formats` (2.1) and `GET /api/images/convert/formats`
   * (2.2), e.g. `[{ source: 'csv', target: ['json', 'xml', 'yaml'] }, …]`.
   *
   * Sources and targets keep their registration order. The docs list the
   * text formats alphabetically but the images as `png`, `jpeg`, `svg`, so
   * no sorting fits both: each registrar's list is written in the order of
   * its own section (2.1 §1.3.3, 2.2 §1.3.4).
   */
  formats(type: TransformationType): TransformationFormats[] {
    const targetsBySource = new Map<string, string[]>();
    for (const { source, target } of this.list(type)) {
      const targets = targetsBySource.get(source) ?? [];
      targets.push(target);
      targetsBySource.set(source, targets);
    }
    // A `Map` keeps insertion order.
    return [...targetsBySource].map(([source, target]) => ({ source, target }));
  }
}

/** Formats are compared in lower case, so `CSV` and `csv` are one format. */
function directionKey(source: string, target: string): string {
  return `${source.toLowerCase()}->${target.toLowerCase()}`;
}
