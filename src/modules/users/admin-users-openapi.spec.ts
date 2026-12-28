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
import { AdminUsersController } from './admin-users.controller';
import { USER_LIST_PARAM_NAMES } from './user-list-params';
import { UserListService } from './user-list.service';
import { UsersListAuditInterceptor } from './users-list-audit.interceptor';
import { UsersListThrottleGuard } from './users-list-throttle.guard';

/**
 * Builds the real OpenAPI document from `AdminUsersController` (service
 * mocked, no DB) and checks the contract the docs promise for 1.7.
 */
describe('Admin users OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [AdminUsersController],
      providers: [{ provide: UserListService, useValue: {} }],
    })
      // Only the docs are built here; the guard and interceptor never run.
      .overrideGuard(UsersListThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideInterceptor(UsersListAuditInterceptor)
      .useValue({ intercept: () => undefined })
      .compile();

    app = module.createNestApplication();
    await app.init();
    document = buildOpenApiDocument(app);
  });

  afterAll(() => app.close());

  const operation = (): OperationObject => {
    const found = document.paths['/admin/users']?.get;
    if (!found) throw new Error('GET /admin/users is not documented');
    return found;
  };

  const parameter = (name: string) => {
    const found = (operation().parameters as ParameterObject[]).find(
      (p) => p.name === name,
    );
    if (!found) throw new Error(`query parameter ${name} is not documented`);
    return found;
  };

  const response = (status: string) =>
    operation().responses[status] as ResponseObject;

  it('documents GET /admin/users only', () => {
    expect(Object.keys(document.paths)).toEqual(['/admin/users']);
    expect(Object.keys(document.paths['/admin/users'])).toEqual(['get']);
  });

  it('is protected by the access_token cookie', () => {
    expect(operation().security).toEqual([{ access_token: [] }]);
  });

  it('lists exactly the accepted query parameters, all optional', () => {
    const params = operation().parameters as ParameterObject[];
    expect(params.map((p) => p.name).sort()).toEqual(
      [...USER_LIST_PARAM_NAMES].sort(),
    );
    for (const p of params) {
      expect(p.in).toBe('query');
      expect(p.required).toBe(false);
    }
  });

  it('documents the limit bounds and the enums with their defaults', () => {
    expect(parameter('limit').schema).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 20,
    });
    expect(parameter('searchBy').schema).toMatchObject({
      enum: ['id', 'email', 'displayName'],
    });
    expect(parameter('status').schema).toMatchObject({
      enum: ['pending', 'active', 'blocked', 'deleting', 'deleted'],
    });
    expect(parameter('sort').schema).toMatchObject({
      enum: ['createdAt', 'id'],
      default: 'createdAt',
    });
    expect(parameter('order').schema).toMatchObject({
      enum: ['asc', 'desc'],
      default: 'desc',
    });
  });

  it('documents search and the period with its edges', () => {
    expect(parameter('search').schema).toMatchObject({ minLength: 3 });
    expect(parameter('search').description).toContain('`searchBy`');
    for (const name of ['created_after', 'created_before']) {
      expect(parameter(name).schema).toEqual({
        type: 'string',
        format: 'date-time',
      });
    }
    expect(parameter('created_after').description).toContain('Inclusive');
    expect(parameter('created_before').description).toContain('Exclusive');
  });

  it('describes the 200 page as { items, nextCursor } without totalCount', () => {
    const schema = response('200').content?.['application/json']?.schema;
    expect(schema).toEqual({
      $ref: '#/components/schemas/UserListPageResponse',
    });
    const page = document.components?.schemas?.[
      'UserListPageResponse'
    ] as SchemaObject;
    expect(Object.keys(page.properties ?? {}).sort()).toEqual([
      'items',
      'nextCursor',
    ]);
    expect(page.required).toEqual(['items', 'nextCursor']);
    expect(page.properties?.items).toMatchObject({
      type: 'array',
      items: { $ref: '#/components/schemas/UserProfileResponse' },
    });
    expect(page.properties?.nextCursor).toMatchObject({
      type: 'string',
      nullable: true,
    });
  });

  it('documents every error answer with its codes', () => {
    expect(Object.keys(operation().responses).sort()).toEqual(
      ['200', '400', '401', '403', '429', '503'].sort(),
    );
    expect(response('400').description).toContain('`bad_request`');
    expect(response('400').description).toContain('`invalid_cursor`');
    expect(response('401').description).toContain('`invalid_session`');
    expect(response('403').description).toContain('`users@list`');
    expect(response('403').description).not.toContain('csrf');
    expect(response('429').description).toContain('60');
    expect(response('429').description).toContain('120');
    expect(response('429').content?.['application/json']?.schema).toEqual({
      $ref: '#/components/schemas/RateLimitErrorDto',
    });
    expect(response('503').description).toContain(
      '`authorization_unavailable`',
    );
    expect(response('503').description).toContain('`service_unavailable`');
  });
});
