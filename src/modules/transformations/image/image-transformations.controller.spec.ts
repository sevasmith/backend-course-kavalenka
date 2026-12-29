import { Readable } from 'node:stream';

import type { FastifyReply, FastifyRequest } from 'fastify';

import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { TransformationErrors } from '../transformation-errors';
import type {
  TransformationService,
  TransformedFile,
} from '../transformation.service';
import { TextTransformersRegistrar } from '../text/text-transformers.registrar';
import { TransformerRegistry } from '../transformer.registry';
import type { ImageTransformationOperation } from './image-transformation.operation';
import { ImageTransformationsController } from './image-transformations.controller';
import { ImageTransformersRegistrar } from './image-transformers.registrar';

describe('ImageTransformationsController', () => {
  const transform = jest.fn<Promise<TransformedFile>, unknown[]>();
  const operation = {
    type: 'image',
  } as unknown as ImageTransformationOperation;
  const registry = new TransformerRegistry();
  // The text directions share the registry and must not be listed.
  new TextTransformersRegistrar(registry).onModuleInit();
  new ImageTransformersRegistrar(registry).onModuleInit();
  const controller = new ImageTransformationsController(
    { transform } as unknown as TransformationService,
    operation,
    registry,
  );

  const request = {} as FastifyRequest;
  const header = jest.fn();
  const reply = { header } as unknown as FastifyReply;

  beforeEach(() => {
    transform.mockReset();
    header.mockReset().mockReturnValue(reply);
  });

  describe('POST /api/images/convert', () => {
    it('requires transformations@convert', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          ImageTransformationsController.prototype['convert'],
        ),
      ).toEqual({ permission: 'transformations', action: 'convert' });
    });

    it('runs the common flow with the image operation and the actor', async () => {
      const result: TransformedFile = {
        transformationId: 'a1b2',
        saveStatus: 'not_requested',
        contentType: 'image/png',
        extension: 'png',
        size: 2,
        file: Readable.from([Buffer.from([1, 2])]),
      };
      transform.mockResolvedValue(result);

      const file = await controller.convert('user-1', request, reply);

      expect(transform).toHaveBeenCalledWith(request, 'user-1', operation);
      expect(file.getStream()).toBe(result.file);
      expect(file.getHeaders()).toEqual({
        type: 'image/png',
        disposition: 'attachment; filename="converted.png"',
        length: 2,
      });
      expect(header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
    });

    it('passes an error on and sets no file headers', async () => {
      const error = TransformationErrors.unsupportedDirection();
      transform.mockRejectedValue(error);

      await expect(controller.convert('user-1', request, reply)).rejects.toBe(
        error,
      );
      expect(header).not.toHaveBeenCalled();
    });
  });

  describe('GET /api/images/convert/formats', () => {
    it('requires transformations@convert', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          ImageTransformationsController.prototype['formats'],
        ),
      ).toEqual({ permission: 'transformations', action: 'convert' });
    });

    it('lists exactly the directions of §1.3.4, in its order', () => {
      expect(controller.formats()).toEqual([
        { source: 'png', target: ['jpeg'] },
        { source: 'jpeg', target: ['png'] },
        { source: 'svg', target: ['png', 'jpeg'] },
      ]);
    });
  });
});
