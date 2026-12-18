import { Test } from '@nestjs/testing';

import { TextTransformersRegistrar } from '../text/text-transformers.registrar';
import { TransformationType } from '../transformation.types';
import { TransformerRegistry } from '../transformer.registry';
import { ImageTransformersRegistrar } from './image-transformers.registrar';
import { jpegToPng, pngToJpeg } from './raster-transformers';
import { svgToJpeg, svgToPng } from './svg-transformers';

describe('ImageTransformersRegistrar', () => {
  it('registers exactly the four directions in §1.3.4 order on module init', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [TransformerRegistry, ImageTransformersRegistrar],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get(TransformerRegistry);
    const type = TransformationType.IMAGE;
    expect(registry.list()).toEqual([
      { type, source: 'png', target: 'jpeg' },
      { type, source: 'jpeg', target: 'png' },
      { type, source: 'svg', target: 'png' },
      { type, source: 'svg', target: 'jpeg' },
    ]);
    // Descriptors only: the app process never loads the `sharp` files.
    // Each `modulePath` is the file that exports the direction, which the
    // worker process loads (its `__filename`).
    for (const transformer of [pngToJpeg, jpegToPng, svgToPng, svgToJpeg]) {
      expect(registry.get(transformer.source, transformer.target)).toEqual({
        type: transformer.type,
        source: transformer.source,
        target: transformer.target,
        modulePath: transformer.modulePath,
      });
    }

    await moduleRef.close();
  });

  it('shares one registry with the 12 text directions', () => {
    const registry = new TransformerRegistry();
    new TextTransformersRegistrar(registry).onModuleInit();
    new ImageTransformersRegistrar(registry).onModuleInit();

    expect(registry.list(TransformationType.FILE)).toHaveLength(12);
    expect(registry.list(TransformationType.IMAGE)).toHaveLength(4);
  });

  it('fails when a direction is registered twice', () => {
    const registry = new TransformerRegistry();
    const registrar = new ImageTransformersRegistrar(registry);
    registrar.onModuleInit();

    expect(() => registrar.onModuleInit()).toThrow(
      'Transformer "png->jpeg" is already registered',
    );
  });
});
