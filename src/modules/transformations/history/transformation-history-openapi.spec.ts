import { INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  ResponseObject,
  SchemaObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { buildOpenApiDocument } from '@/core/http/openapi';
import { UsersService } from '@/modules/users/users.service';
import { ImageTransformersRegistrar } from '../image/image-transformers.registrar';
import { TextTransformersRegistrar } from '../text/text-transformers.registrar';
import { TransformerRegistry } from '../transformer.registry';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import {
  HISTORY_SOURCE_FORMATS,
  HISTORY_TARGET_FORMATS,
} from './transformation-history-api-docs';
import { TransformationHistoryAuditInterceptor } from './transformation-history-audit.interceptor';
import { HISTORY_PARAM_NAMES } from './transformation-history-params';
import { TransformationHistoryThrottleGuard } from './transformation-history-throttle.guard';
import { TransformationHistoryController } from './transformation-history.controller';
import { TransformationHistoryService } from './transformation-history.service';

const SELF = '/api/transformations/history';
const ADMIN = '/admin/users/{userId}/transformations/history';

/**
 * Builds the real OpenAPI document from both history controllers
 * (dependencies mocked, no DB) and checks the contract the docs promise
 * for 2.3 (plan task 12).
 */
describe('Transformation history OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        TransformationHistoryController,
        AdminTransformationHistoryController,
      ],
      providers: [
        { provide: TransformationHistoryService, useValue: {} },
        { provide: UsersService, useValue: {} },
        { provide: TransformerRegistry, useValue: {} },
      ],
    })
      // Only the docs are built here; the guard and interceptor never run.
      .overrideGuard(TransformationHistoryThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideInterceptor(TransformationHistoryAuditInterceptor)
      .useValue({ intercept: () => undefined })
      .compile();

    app = module.createNestApplication();
    await app.init();
    document = buildOpenApiDocument(app);
  });

  afterAll(() => app.close());

  const operation = (path: string): OperationObject => {
    const found = document.paths[path]?.get;
    if (!found) throw new Error(`GET ${path} is not documented`);
    return found;
  };

  const parameters = (path: string) =>
    operation(path).parameters as ParameterObject[];

  const query = (path: string, name: string) => {
    const found = parameters(path).find(
      (p) => p.in === 'query' && p.name === name,
    );
    if (!found) throw new Error(`query parameter ${name} is not documented`);
    return found;
  };

  const response = (path: string, status: string) =>
    operation(path).responses[status] as ResponseObject;

  const schema = (name: string) =>
    document.components?.schemas?.[name] as SchemaObject;

  it('documents exactly the two GET routes', () => {
    expect(Object.keys(document.paths).sort()).toEqual([ADMIN, SELF].sort());
    expect(Object.keys(document.paths[SELF])).toEqual(['get']);
    expect(Object.keys(document.paths[ADMIN])).toEqual(['get']);
  });

  describe.each([SELF, ADMIN])('GET %s', (path) => {
    it('is protected by the access_token cookie', () => {
      expect(operation(path).security).toEqual([{ access_token: [] }]);
    });

    it('lists exactly the accepted query parameters, all optional', () => {
      const params = parameters(path).filter((p) => p.in === 'query');
      expect(params.map((p) => p.name)).toEqual([...HISTORY_PARAM_NAMES]);
      for (const p of params) {
        expect(p.required).toBe(false);
      }
    });

    it('documents the limit bounds, the enums and the date-times', () => {
      expect(query(path, 'limit').schema).toEqual({
        type: 'integer',
        minimum: 1,
        maximum: 100,
        default: 20,
      });
      expect(query(path, 'type').schema).toMatchObject({
        enum: ['file', 'image'],
      });
      expect(query(path, 'status').schema).toMatchObject({
        enum: ['success', 'error'],
      });
      expect(query(path, 'sourceFormat').schema).toMatchObject({
        enum: ['csv', 'json', 'xml', 'yaml', 'png', 'jpeg', 'svg'],
      });
      expect(query(path, 'targetFormat').schema).toMatchObject({
        enum: ['json', 'xml', 'yaml', 'csv', 'jpeg', 'png'],
      });
      for (const name of ['createdAtFrom', 'createdAtTo']) {
        expect(query(path, name).schema).toEqual({
          type: 'string',
          format: 'date-time',
        });
      }
      expect(query(path, 'createdAtFrom').description).toContain('Inclusive');
      expect(query(path, 'createdAtTo').description).toContain('Exclusive');
    });

    it('answers 200 with the history page', () => {
      expect(response(path, '200').content?.['application/json']).toEqual({
        schema: { $ref: '#/components/schemas/TransformationHistoryPage' },
      });
    });

    it('documents 400, 401, 403, 429 and 503 with their codes, no CSRF', () => {
      expect(response(path, '400').description).toContain('`bad_request`');
      // One 400 for the query and the cursor, always after the rights.
      expect(response(path, '400').description).toContain('`cursor`');
      expect(response(path, '400').description).not.toContain('invalid_cursor');
      expect(response(path, '400').description).toContain('after the rights');
      expect(response(path, '400').description).not.toContain(
        'before authentication',
      );
      expect(response(path, '401').description).toContain('`invalid_session`');
      expect(response(path, '403').description).toContain(
        '`permission_denied`',
      );
      expect(response(path, '403').description).not.toContain('csrf');
      expect(response(path, '429').description).toContain('60');
      expect(response(path, '429').content?.['application/json']).toEqual({
        schema: { $ref: '#/components/schemas/RateLimitErrorDto' },
      });
      expect(response(path, '503').description).toContain(
        '`authorization_unavailable`',
      );
      expect(response(path, '503').description).toContain(
        '`service_unavailable`',
      );
    });
  });

  it('gives Self no userId and no 404', () => {
    expect(parameters(SELF).map((p) => p.name)).not.toContain('userId');
    expect(Object.keys(operation(SELF).responses).sort()).toEqual(
      ['200', '400', '401', '403', '429', '503'].sort(),
    );
    expect(response(SELF, '403').description).toContain(
      '`transformations@history`',
    );
  });

  it('gives Admin the userId path parameter, its 400 and a 404', () => {
    expect(parameters(ADMIN)).toContainEqual(
      expect.objectContaining({ name: 'userId', in: 'path', required: true }),
    );
    expect(Object.keys(operation(ADMIN).responses).sort()).toEqual(
      ['200', '400', '401', '403', '404', '429', '503'].sort(),
    );
    expect(response(ADMIN, '400').description).toContain('`userId`');
    expect(response(ADMIN, '403').description).toContain(
      '`transformations@history_any`',
    );
    expect(response(ADMIN, '404').description).toContain('`not_found`');
    expect(response(ADMIN, '503').description).toContain('target user');
  });

  it('describes the page as { items, nextCursor }', () => {
    const page = schema('TransformationHistoryPage');
    expect(page.required).toEqual(['items', 'nextCursor']);
    expect(page.properties?.items).toMatchObject({
      type: 'array',
      items: { $ref: '#/components/schemas/TransformationHistoryItem' },
    });
    expect(page.properties?.nextCursor).toMatchObject({
      type: 'string',
      nullable: true,
    });
  });

  it('describes the item with its 13 public fields, storage fields included', () => {
    const item = schema('TransformationHistoryItem');
    const fields = [
      'id',
      'type',
      'sourceFormat',
      'targetFormat',
      'status',
      'inputSize',
      'outputSize',
      'durationMs',
      'errorCode',
      'createdAt',
      'storageStatus',
      'hasStoredFile',
      'fileExpiresAt',
    ];

    expect(Object.keys(item.properties ?? {})).toEqual(fields);
    expect(item.required).toEqual(fields);
    expect(item.properties).toMatchObject({
      outputSize: { type: 'integer', nullable: true },
      errorCode: { type: 'string', nullable: true },
      createdAt: { type: 'string', format: 'date-time' },
      hasStoredFile: { type: 'boolean' },
      fileExpiresAt: { type: 'string', format: 'date-time', nullable: true },
    });
    expect(schema('TransformationStorageStatus').enum).toEqual([
      'not_requested',
      'pending',
      'available',
      'error',
    ]);
  });
});

describe('Transformation history format enums', () => {
  it('match what the text and image registrars register', () => {
    const registry = new TransformerRegistry();
    new TextTransformersRegistrar(registry).onModuleInit();
    new ImageTransformersRegistrar(registry).onModuleInit();
    const directions = registry.list();

    expect(HISTORY_SOURCE_FORMATS).toEqual([
      ...new Set(directions.map(({ source }) => source)),
    ]);
    expect(HISTORY_TARGET_FORMATS).toEqual([
      ...new Set(directions.map(({ target }) => target)),
    ]);
  });
});
