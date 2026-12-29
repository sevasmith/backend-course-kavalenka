import { INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ResponseObject,
  SchemaObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { CSRF_HEADER } from '@/core/http/csrf.guard';
import { buildOpenApiDocument } from '@/core/http/openapi';
import { TransformationService } from '../transformation.service';
import { TransformerRegistry } from '../transformer.registry';
import { TextTransformationOperation } from './text-transformation.operation';
import { TextTransformationsController } from './text-transformations.controller';

/**
 * Builds the real OpenAPI document from `TextTransformationsController`
 * (dependencies mocked, no DB) and checks the contract the docs promise
 * for 2.1 (plan task 15).
 */
describe('Text transformations OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [TextTransformationsController],
      providers: [
        { provide: TransformationService, useValue: {} },
        { provide: TextTransformationOperation, useValue: {} },
        { provide: TransformerRegistry, useValue: {} },
      ],
    }).compile();

    app = module.createNestApplication();
    await app.init();
    document = buildOpenApiDocument(app);
  });

  afterAll(() => app.close());

  const operation = (path: string, method: 'get' | 'post') => {
    const found = document.paths[path]?.[method];
    if (!found) throw new Error(`${method} ${path} is not documented`);
    return found;
  };
  const convert = () => operation('/api/convert', 'post');
  const formats = () => operation('/api/convert/formats', 'get');

  const response = (op: OperationObject, status: string) =>
    op.responses[status] as ResponseObject;

  it('documents exactly the two routes', () => {
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/convert',
      '/api/convert/formats',
    ]);
    expect(Object.keys(document.paths['/api/convert'])).toEqual(['post']);
    expect(Object.keys(document.paths['/api/convert/formats'])).toEqual([
      'get',
    ]);
  });

  describe('POST /api/convert', () => {
    it('takes a multipart body: `file`, the `targetFormat` enum and `save`', () => {
      const body = convert().requestBody as {
        content: Record<string, { schema: SchemaObject }>;
      };
      const schema = body.content['multipart/form-data']?.schema;

      expect(Object.keys(body.content)).toEqual(['multipart/form-data']);
      expect(schema?.required).toEqual(['file', 'targetFormat']);
      expect(Object.keys(schema?.properties ?? {})).toEqual([
        'file',
        'targetFormat',
        'save',
      ]);
      expect(schema?.properties).toMatchObject({
        file: { type: 'string', format: 'binary' },
        targetFormat: { type: 'string', enum: ['csv', 'json', 'xml', 'yaml'] },
        save: { type: 'string', enum: ['true', 'false'], default: 'false' },
      });
    });

    it('returns the file in the target format as an attachment', () => {
      const ok = response(convert(), '200');

      expect(Object.keys(ok.content ?? {}).sort()).toEqual(
        [
          'application/json',
          'application/xml; charset=utf-8',
          'application/yaml',
          'text/csv; charset=utf-8',
        ].sort(),
      );
      for (const media of Object.values(ok.content ?? {})) {
        expect(media.schema).toEqual({ type: 'string', format: 'binary' });
      }
      expect(Object.keys(ok.headers ?? {}).sort()).toEqual(
        [
          'Cache-Control',
          'Content-Disposition',
          'X-Content-Type-Options',
          'X-Save-Status',
          'X-Transformation-Id',
        ].sort(),
      );
      expect(JSON.stringify(ok.headers)).toContain('converted.');
    });

    it('documents every error status with the 2.1 details and no 500', () => {
      const op = convert();
      const text = (status: string) => response(op, status).description;

      expect(Object.keys(op.responses).sort()).toEqual(
        ['200', '400', '401', '403', '413', '415', '429', '503', '504'].sort(),
      );
      expect(text('400')).toContain('`targetFormat`');
      expect(text('400')).toContain('`save`');
      expect(text('403')).toContain('transformations@convert');
      expect(text('403')).toContain('csrf_rejected');
      expect(text('413')).toContain('10 MiB');
      expect(text('413')).toContain('too much memory');
      expect(text('503')).toContain('waiting already');
      expect(text('415')).toContain('CSV → JSON');
      expect(text('415')).toContain('YAML → XML');
      expect(text('504')).toContain('gateway_timeout');
    });

    it('requires the access cookie and documents the CSRF header', () => {
      const op = convert();

      expect(op.security).toEqual([{ access_token: [] }]);
      expect(op.parameters).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: CSRF_HEADER, in: 'header' }),
        ]),
      );
    });

    it('states the representation rules (§1.3.2, Note 3)', () => {
      const description = convert().description ?? '';

      for (const rule of [
        'required header',
        'array of objects',
        'flat objects with the same keys',
        '<rows><row><field name="column">',
        '`@name`',
        '`#text`',
        '<root><item>',
        'data types are kept',
        '50 MiB',
      ]) {
        expect(description).toContain(rule);
      }
    });
  });

  describe('GET /api/convert/formats', () => {
    it('returns the direction list of §1.3.3', () => {
      const ok = response(formats(), '200');
      const schema = ok.content?.['application/json']?.schema as SchemaObject;

      expect(schema.type).toBe('array');
      expect(schema.example).toEqual([
        { source: 'csv', target: ['json', 'xml', 'yaml'] },
        { source: 'json', target: ['csv', 'xml', 'yaml'] },
        { source: 'xml', target: ['csv', 'json', 'yaml'] },
        { source: 'yaml', target: ['csv', 'json', 'xml'] },
      ]);
    });

    it('is a protected read: cookie auth, no CSRF header or csrf_rejected', () => {
      const op = formats();
      const text = (status: string) => response(op, status).description;

      expect(op.security).toEqual([{ access_token: [] }]);
      expect(Object.keys(op.responses).sort()).toEqual(
        ['200', '401', '403', '429', '503'].sort(),
      );
      expect(text('403')).toContain('transformations@convert');
      expect(text('403')).not.toContain('csrf_rejected');
      expect(op.parameters ?? []).toEqual([]);
    });
  });
});
