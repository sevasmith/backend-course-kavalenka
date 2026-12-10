import { Readable } from 'node:stream';

import { StreamableFile } from '@nestjs/common';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { REQUIRED_PERMISSION_KEY } from '@/modules/rbac/rbac.decorators';
import { TransformationErrors } from '../transformation-errors';
import type {
  TransformationService,
  TransformedFile,
} from '../transformation.service';
import { TransformationType } from '../transformation.types';
import { TransformerRegistry } from '../transformer.registry';
import type { Transformer } from '../transformer.types';
import type { TextTransformationOperation } from './text-transformation.operation';
import {
  TextTransformationsController,
  toFormatsList,
} from './text-transformations.controller';
import { TEXT_TRANSFORMERS } from './text-transformers';

describe('TextTransformationsController', () => {
  const transform = jest.fn<Promise<TransformedFile>, unknown[]>();
  const service = { transform } as unknown as TransformationService;
  const operation = {
    type: 'file',
  } as unknown as TextTransformationOperation;
  const registry = new TransformerRegistry();
  for (const transformer of TEXT_TRANSFORMERS) {
    registry.register(transformer);
  }
  // An image direction (2.2) in the same registry must not be listed.
  registry.register({
    type: TransformationType.IMAGE,
    source: 'png',
    target: 'jpeg',
  } as Transformer<unknown>);
  const controller = new TextTransformationsController(
    service,
    operation,
    registry,
  );

  const request = {} as FastifyRequest;
  const header = jest.fn();
  const reply = { header } as unknown as FastifyReply;

  const transformed = (): TransformedFile => ({
    transformationId: 'a1b2',
    contentType: 'application/json',
    extension: 'json',
    size: 2,
    file: Readable.from(['[]']),
  });

  beforeEach(() => {
    transform.mockReset();
    header.mockReset().mockReturnValue(reply);
  });

  describe('POST /convert', () => {
    it('requires transformations@convert', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          TextTransformationsController.prototype['convert'],
        ),
      ).toEqual({ permission: 'transformations', action: 'convert' });
    });

    it('runs the common flow with the text operation and the actor', async () => {
      transform.mockResolvedValue(transformed());

      await controller.convert('user-1', request, reply);

      expect(transform).toHaveBeenCalledWith(request, 'user-1', operation);
    });

    it('returns the result as a download named converted.<ext>', async () => {
      const result = transformed();
      transform.mockResolvedValue(result);

      const file = await controller.convert('user-1', request, reply);

      expect(file).toBeInstanceOf(StreamableFile);
      expect(file.getStream()).toBe(result.file);
      expect(file.getHeaders()).toEqual({
        type: 'application/json',
        disposition: 'attachment; filename="converted.json"',
        length: 2,
      });
    });

    it('forbids sniffing and caching the result', async () => {
      transform.mockResolvedValue(transformed());

      await controller.convert('user-1', request, reply);

      expect(header).toHaveBeenCalledWith('X-Content-Type-Options', 'nosniff');
      expect(header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });

    it('passes an error on and sets no file headers', async () => {
      const error = TransformationErrors.badRequest('Bad field');
      transform.mockRejectedValue(error);

      await expect(controller.convert('user-1', request, reply)).rejects.toBe(
        error,
      );
      expect(header).not.toHaveBeenCalled();
    });
  });

  describe('GET /convert/formats', () => {
    it('requires transformations@convert', () => {
      expect(
        Reflect.getMetadata(
          REQUIRED_PERMISSION_KEY,
          TextTransformationsController.prototype['formats'],
        ),
      ).toEqual({ permission: 'transformations', action: 'convert' });
    });

    it('lists exactly the directions of §1.3.3', () => {
      expect(controller.formats()).toEqual([
        { source: 'csv', target: ['json', 'xml', 'yaml'] },
        { source: 'json', target: ['csv', 'xml', 'yaml'] },
        { source: 'xml', target: ['csv', 'json', 'yaml'] },
        { source: 'yaml', target: ['csv', 'json', 'xml'] },
      ]);
    });
  });

  describe('toFormatsList', () => {
    it('sorts sources and targets whatever the registration order', () => {
      const file = TransformationType.FILE;
      expect(
        toFormatsList([
          { type: file, source: 'yaml', target: 'json' },
          { type: file, source: 'csv', target: 'xml' },
          { type: file, source: 'csv', target: 'json' },
        ]),
      ).toEqual([
        { source: 'csv', target: ['json', 'xml'] },
        { source: 'yaml', target: ['json'] },
      ]);
    });

    it('is empty when nothing is registered', () => {
      expect(toFormatsList([])).toEqual([]);
    });
  });
});
