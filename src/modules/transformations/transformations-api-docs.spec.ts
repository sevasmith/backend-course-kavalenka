import { Controller, INestApplication, Post } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ResponseObject,
  SchemaObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { CSRF_HEADER } from '@/core/http/csrf.guard';
import { ACCESS_TOKEN_COOKIE, buildOpenApiDocument } from '@/core/http/openapi';
import {
  ApiTransformationErrors,
  ApiTransformationFileBody,
  ApiTransformedFileResponse,
} from './transformations-api-docs';

/** A test-only route shaped like the 2.1 and 2.2 endpoints. */
@Controller('docs-test')
class TransformationDocsTestController {
  @Post('convert')
  @ApiTransformationFileBody({
    description: 'A CSV file.',
    fields: {
      targetFormat: { type: 'string', enum: ['json', 'xml'] },
      save: { type: 'boolean' },
    },
    requiredFields: ['targetFormat'],
  })
  @ApiTransformationErrors({
    maxFileBytes: 10 * 1024 * 1024,
    badRequest: 'an invalid `targetFormat`',
    supported: 'CSV → JSON, CSV → XML',
  })
  @ApiTransformedFileResponse({
    contentTypes: ['application/json'],
    exampleFileName: 'converted.json',
  })
  convert() {}

  @Post('convert-images')
  @ApiTransformationErrors({
    maxFileBytes: 1000,
    unavailable: 'the image library',
  })
  convertImages() {}
}

describe('Transformation OpenAPI decorators', () => {
  let app: INestApplication;
  let document: OpenAPIObject;
  let op: OperationObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TransformationDocsTestController],
    }).compile();
    app = module.createNestApplication();
    await app.init();
    document = buildOpenApiDocument(app);
    const found = document.paths['/docs-test/convert']?.post;
    if (!found) throw new Error('POST /docs-test/convert is not documented');
    op = found;
  });

  afterAll(() => app.close());

  const description = (status: string) =>
    (op.responses[status] as ResponseObject | undefined)?.description;

  it('documents a multipart body with one binary `file` and the fields', () => {
    const body = op.requestBody as {
      content: Record<string, { schema: SchemaObject }>;
    };
    const schema = body.content['multipart/form-data']?.schema;

    expect(Object.keys(body.content)).toEqual(['multipart/form-data']);
    expect(schema?.required).toEqual(['file', 'targetFormat']);
    expect(schema?.properties).toEqual({
      file: { type: 'string', format: 'binary' },
      targetFormat: { type: 'string', enum: ['json', 'xml'] },
      save: { type: 'boolean' },
    });
  });

  it('documents the id and save status headers on the 200 (2.4)', () => {
    const { headers } = op.responses['200'] as ResponseObject;

    expect(headers?.['X-Transformation-Id']).toMatchObject({
      schema: { type: 'string', format: 'uuid' },
    });
    // Never `available`: the background save finishes after the response.
    expect(headers?.['X-Save-Status']).toMatchObject({
      schema: { type: 'string', enum: ['not_requested', 'pending', 'error'] },
    });
  });

  it('documents every shared error status and no 500', () => {
    expect(Object.keys(op.responses).sort()).toEqual(
      expect.arrayContaining([
        '400',
        '401',
        '403',
        '413',
        '415',
        '429',
        '503',
        '504',
      ]),
    );
    expect(op.responses['500']).toBeUndefined();
  });

  it('requires the access cookie and documents the CSRF header', () => {
    expect(op.security).toEqual([{ [ACCESS_TOKEN_COOKIE]: [] }]);
    expect(op.parameters).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: CSRF_HEADER, in: 'header' }),
      ]),
    );
  });

  it('puts both 403 codes and both 503 causes into one description each', () => {
    expect(description('403')).toContain('transformations@convert');
    expect(description('403')).toContain('csrf_rejected');
    expect(description('503')).toContain('service_unavailable');
    expect(description('503')).toContain('authorization_unavailable');
  });

  it('adds the operation details to 400, 413 and 415', () => {
    expect(description('400')).toContain('`targetFormat`');
    expect(description('413')).toContain('10 MiB');
    expect(description('415')).toContain('CSV → JSON');
    expect(description('504')).toContain('gateway_timeout');
  });

  it('lists the shared 503 causes and adds the operation one', () => {
    const images = document.paths['/docs-test/convert-images']?.post;
    const imagesDescription = (images?.responses['503'] as ResponseObject)
      .description;

    expect(description('503')).toContain(
      'the history database or the temporary area is unavailable',
    );
    expect(imagesDescription).toContain(
      'the history database, the temporary area or the image library is unavailable',
    );
    expect((images?.responses['413'] as ResponseObject).description).toContain(
      '1000 bytes',
    );
  });
});
