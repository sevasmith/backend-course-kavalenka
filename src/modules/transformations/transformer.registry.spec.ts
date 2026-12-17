import { UnsupportedMediaTypeException } from '@nestjs/common';

import { TransformationType } from './transformation.types';
import { TransformerRegistry } from './transformer.registry';
import type { Transformer } from './transformer.types';

/** A fake transformer: the registry only reads its direction and type. */
function transformer(
  source: string,
  target: string,
  type: TransformationType = TransformationType.FILE,
): Transformer<unknown> {
  return {
    type,
    source,
    target,
    modulePath: __filename,
    transform: jest.fn(),
  };
}

describe('TransformerRegistry', () => {
  let registry: TransformerRegistry;

  beforeEach(() => {
    registry = new TransformerRegistry();
  });

  describe('get', () => {
    it('returns the transformer of the pair', () => {
      const csvToJson = transformer('csv', 'json');
      const jsonToCsv = transformer('json', 'csv');
      registry.register(csvToJson);
      registry.register(jsonToCsv);

      expect(registry.get('csv', 'json')).toBe(csvToJson);
      expect(registry.get('json', 'csv')).toBe(jsonToCsv);
    });

    it('compares formats case-insensitively', () => {
      const csvToJson = transformer('csv', 'json');
      registry.register(csvToJson);

      expect(registry.get('CSV', 'Json')).toBe(csvToJson);
    });

    it('throws 415 unsupported_media_type for an unknown pair', () => {
      registry.register(transformer('csv', 'json'));

      let error: unknown;
      try {
        registry.get('csv', 'xml');
      } catch (caught) {
        error = caught;
      }

      expect(error).toBeInstanceOf(UnsupportedMediaTypeException);
      expect((error as UnsupportedMediaTypeException).getResponse()).toEqual(
        expect.objectContaining({ code: 'unsupported_media_type' }),
      );
    });

    it('does not treat the reverse direction as registered', () => {
      registry.register(transformer('csv', 'json'));

      expect(() => registry.get('json', 'csv')).toThrow(
        UnsupportedMediaTypeException,
      );
    });
  });

  describe('register', () => {
    it('rejects a second transformer for the same direction', () => {
      registry.register(transformer('csv', 'json'));

      expect(() => registry.register(transformer('CSV', 'JSON'))).toThrow(
        'already registered',
      );
      expect(registry.list()).toHaveLength(1);
    });
  });

  describe('list', () => {
    beforeEach(() => {
      registry.register(transformer('csv', 'json'));
      registry.register(transformer('png', 'jpeg', TransformationType.IMAGE));
      registry.register(transformer('json', 'yaml'));
    });

    it('lists all directions in registration order', () => {
      expect(registry.list()).toEqual([
        { type: 'file', source: 'csv', target: 'json' },
        { type: 'image', source: 'png', target: 'jpeg' },
        { type: 'file', source: 'json', target: 'yaml' },
      ]);
    });

    it('lists only the directions of the given type', () => {
      expect(registry.list(TransformationType.IMAGE)).toEqual([
        { type: 'image', source: 'png', target: 'jpeg' },
      ]);
    });

    it('returns a copy, so a caller cannot change the registry', () => {
      registry.list().pop();

      expect(registry.list()).toHaveLength(3);
    });
  });

  describe('formats', () => {
    it('groups by source and keeps the registration order', () => {
      registry.register(transformer('yaml', 'json'));
      registry.register(transformer('csv', 'xml'));
      registry.register(transformer('yaml', 'csv'));
      registry.register(transformer('csv', 'json'));

      expect(registry.formats(TransformationType.FILE)).toEqual([
        { source: 'yaml', target: ['json', 'csv'] },
        { source: 'csv', target: ['xml', 'json'] },
      ]);
    });

    it('lists only the directions of the given type', () => {
      registry.register(transformer('csv', 'json'));
      registry.register(transformer('png', 'jpeg', TransformationType.IMAGE));

      expect(registry.formats(TransformationType.IMAGE)).toEqual([
        { source: 'png', target: ['jpeg'] },
      ]);
    });

    it('is empty when nothing of the type is registered', () => {
      expect(registry.formats(TransformationType.FILE)).toEqual([]);
    });
  });
});
