import { INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  ResponseObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { buildOpenApiDocument } from '@/core/http/openapi';
import { UsersService } from '@/modules/users/users.service';
import { AdminTransformationDownloadController } from './admin-transformation-download.controller';
import { TransformationDownloadAuditInterceptor } from './transformation-download-audit.interceptor';
import { TransformationDownloadController } from './transformation-download.controller';
import { TransformationDownloadService } from './transformation-download.service';

const SELF = '/api/transformations/history/{itemId}/download';
const ADMIN = '/admin/users/{userId}/transformations/history/{itemId}/download';

/**
 * Builds the real OpenAPI document from both download controllers
 * (dependencies mocked, no DB) and checks the contract the docs promise
 * for 2.4 (plan task 14).
 */
describe('Transformation download OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [
        TransformationDownloadController,
        AdminTransformationDownloadController,
      ],
      providers: [
        { provide: TransformationDownloadService, useValue: {} },
        { provide: UsersService, useValue: {} },
      ],
    })
      // Only the docs are built here; the interceptor never runs.
      .overrideInterceptor(TransformationDownloadAuditInterceptor)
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

  const response = (path: string, status: string) =>
    operation(path).responses[status] as ResponseObject;

  const text = (path: string, status: string) =>
    response(path, status).description;

  describe.each([SELF, ADMIN])('GET %s', (path) => {
    it('is a protected read: the access cookie, no CSRF', () => {
      expect(operation(path).security).toEqual([{ access_token: [] }]);
      expect(text(path, '403')).not.toContain('csrf');
    });

    it('takes itemId as a UUID', () => {
      expect(parameters(path)).toContainEqual(
        expect.objectContaining({
          name: 'itemId',
          in: 'path',
          required: true,
          schema: { type: 'string', format: 'uuid' },
        }),
      );
    });

    it('answers 200 with a binary file of any text or image type', () => {
      const content = response(path, '200').content ?? {};

      expect(Object.keys(content).sort()).toEqual(
        [
          'application/json',
          'application/xml; charset=utf-8',
          'application/yaml',
          'image/jpeg',
          'image/png',
          'text/csv; charset=utf-8',
        ].sort(),
      );
      for (const media of Object.values(content)) {
        expect(media.schema).toEqual({ type: 'string', format: 'binary' });
      }
    });

    it('documents the file headers, without the ones of a conversion', () => {
      const { headers } = response(path, '200');

      expect(Object.keys(headers ?? {}).sort()).toEqual(
        [
          'Cache-Control',
          'Content-Disposition',
          'X-Content-Type-Options',
        ].sort(),
      );
      expect(headers?.['Content-Disposition']).toMatchObject({
        schema: { example: 'attachment; filename="converted.json"' },
      });
    });

    it('documents every error answer as JSON with its code, and no 500', () => {
      expect(Object.keys(operation(path).responses).sort()).toEqual(
        ['200', '400', '401', '403', '404', '409', '429', '503'].sort(),
      );
      for (const status of ['400', '401', '403', '404', '409', '503']) {
        expect(response(path, status).content).toEqual({
          'application/json': {
            schema: { $ref: '#/components/schemas/ApiErrorResponseDto' },
          },
        });
      }
      expect(text(path, '400')).toContain('`itemId`');
      expect(text(path, '400')).toContain('Checked after the rights');
      expect(text(path, '400')).not.toContain('before authentication');
      expect(text(path, '401')).toContain('`invalid_session`');
      expect(text(path, '403')).toContain('`permission_denied`');
      expect(text(path, '404')).toContain('`not_found`');
      expect(text(path, '404')).toContain('expired');
      expect(text(path, '409')).toContain('`file_not_ready`');
      expect(text(path, '429')).toContain('from this IP');
      expect(text(path, '503')).toContain('`authorization_unavailable`');
      expect(text(path, '503')).toContain('`service_unavailable`');
      expect(text(path, '503')).toContain('missing from the storage');
    });
  });

  it('gives Self its own right and no userId', () => {
    expect(parameters(SELF).map(({ name }) => name)).toEqual(['itemId']);
    expect(text(SELF, '403')).toContain('`transformations@download`');
  });

  it('gives Admin the userId, its 400 and the target user causes', () => {
    expect(
      parameters(ADMIN)
        .map(({ name }) => name)
        .sort(),
    ).toEqual(['itemId', 'userId']);
    expect(text(ADMIN, '400')).toContain('`userId`');
    expect(text(ADMIN, '403')).toContain('`transformations@download_any`');
    expect(text(ADMIN, '404')).toContain('target user');
    expect(text(ADMIN, '503')).toContain('target user');
  });
});
