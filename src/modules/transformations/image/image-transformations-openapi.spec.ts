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
import { ImageTransformationOperation } from './image-transformation.operation';
import { ImageTransformationsController } from './image-transformations.controller';

/**
 * Builds the real OpenAPI document from `ImageTransformationsController`
 * (dependencies mocked, no DB) and checks the contract the docs promise
 * for 2.2 (plan task 14).
 */
describe('Image transformations OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [ImageTransformationsController],
      providers: [
        { provide: TransformationService, useValue: {} },
        { provide: ImageTransformationOperation, useValue: {} },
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
  const convert = () => operation('/api/images/convert', 'post');
  const formats = () => operation('/api/images/convert/formats', 'get');

  const response = (op: OperationObject, status: string) =>
    op.responses[status] as ResponseObject;

  it('documents exactly the two routes', () => {
    expect(Object.keys(document.paths).sort()).toEqual([
      '/api/images/convert',
      '/api/images/convert/formats',
    ]);
    expect(Object.keys(document.paths['/api/images/convert'])).toEqual([
      'post',
    ]);
    expect(Object.keys(document.paths['/api/images/convert/formats'])).toEqual([
      'get',
    ]);
  });

  describe('POST /api/images/convert', () => {
    it('takes a multipart body: `file`, `targetFormat`, `options` and `save`', () => {
      const body = convert().requestBody as {
        content: Record<string, { schema: SchemaObject }>;
      };
      const schema = body.content['multipart/form-data']?.schema;

      expect(Object.keys(body.content)).toEqual(['multipart/form-data']);
      expect(schema?.required).toEqual(['file', 'targetFormat']);
      expect(Object.keys(schema?.properties ?? {})).toEqual([
        'file',
        'targetFormat',
        'options',
        'save',
      ]);
      expect(schema?.properties).toMatchObject({
        file: { type: 'string', format: 'binary' },
        targetFormat: { type: 'string', enum: ['png', 'jpeg'] },
        options: { type: 'string' },
        save: { type: 'string', enum: ['true', 'false'], default: 'false' },
      });
    });

    it('returns a PNG or a JPEG as an attachment', () => {
      const ok = response(convert(), '200');

      expect(Object.keys(ok.content ?? {})).toEqual([
        'image/png',
        'image/jpeg',
      ]);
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
      expect(JSON.stringify(ok.headers)).toContain('converted.jpeg');
    });

    it('documents every error status with the 2.2 details and no 500', () => {
      const op = convert();
      const text = (status: string) => response(op, status).description;

      expect(Object.keys(op.responses).sort()).toEqual(
        ['200', '400', '401', '403', '413', '415', '429', '503', '504'].sort(),
      );
      expect(text('400')).toContain('`options`');
      expect(text('400')).toContain('4096 px per side');
      expect(text('400')).toContain('16,777,216 pixels');
      expect(text('403')).toContain('transformations@convert');
      expect(text('403')).toContain('csrf_rejected');
      expect(text('413')).toContain('10 MiB');
      expect(text('413')).toContain('too much memory');
      expect(text('503')).toContain('waiting already');
      expect(text('415')).toContain(
        'PNG → JPEG, JPEG → PNG, SVG → PNG, SVG → JPEG',
      );
      expect(text('503')).toContain('the image library is unavailable');
      expect(text('503')).toContain('authorization_unavailable');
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

    it('states the `options` rules, defaults and SVG rules (§1.3.2, §1.3.3)', () => {
      const description = convert().description ?? '';

      for (const rule of [
        '| `quality` | integer 1–100 | a JPEG target | 85 |',
        '| `background` | `#RRGGBB` | a JPEG target | `#ffffff` |',
        '| `width` | integer 1–4096 | an SVG source |',
        '| `height` | integer 1–4096 | an SVG source |',
        '1024×1024',
        'aspect ratio',
        '`script`',
        '`foreignObject`',
        'metadata',
        '50 MiB',
      ]) {
        expect(description).toContain(rule);
      }
    });
  });

  describe('GET /api/images/convert/formats', () => {
    it('returns the direction list of §1.3.4, in its order', () => {
      const ok = response(formats(), '200');
      const schema = ok.content?.['application/json']?.schema as SchemaObject;

      expect(schema.type).toBe('array');
      expect(schema.example).toEqual([
        { source: 'png', target: ['jpeg'] },
        { source: 'jpeg', target: ['png'] },
        { source: 'svg', target: ['png', 'jpeg'] },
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
