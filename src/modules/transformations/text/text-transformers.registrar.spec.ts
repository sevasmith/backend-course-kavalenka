import { Test } from '@nestjs/testing';

import { TransformationType } from '../transformation.types';
import { TransformerRegistry } from '../transformer.registry';
import { TEXT_TRANSFORMERS, csvToJson, yamlToXml } from './text-transformers';
import { TextTransformersRegistrar } from './text-transformers.registrar';

describe('TextTransformersRegistrar', () => {
  it('registers the 12 text directions in task.md order on module init', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [TransformerRegistry, TextTransformersRegistrar],
    }).compile();
    await moduleRef.init();

    const registry = moduleRef.get(TransformerRegistry);
    expect(registry.list(TransformationType.FILE)).toEqual(
      TEXT_TRANSFORMERS.map(({ source, target }) => ({
        type: TransformationType.FILE,
        source,
        target,
      })),
    );
    expect(registry.list(TransformationType.FILE)).toHaveLength(12);
    expect(registry.get('csv', 'json')).toBe(csvToJson);
    expect(registry.get('yaml', 'xml')).toBe(yamlToXml);

    await moduleRef.close();
  });

  it('registers no image directions', () => {
    const registry = new TransformerRegistry();
    new TextTransformersRegistrar(registry).onModuleInit();

    expect(registry.list(TransformationType.IMAGE)).toEqual([]);
  });

  it('fails the startup when a direction is registered twice', async () => {
    // A second registrar instance registers the same 12 directions again.
    const moduleRef = await Test.createTestingModule({
      providers: [
        TransformerRegistry,
        TextTransformersRegistrar,
        { provide: 'SECOND_REGISTRAR', useClass: TextTransformersRegistrar },
      ],
    }).compile();

    await expect(moduleRef.init()).rejects.toThrow(
      'Transformer "csv->json" is already registered',
    );
  });
});
