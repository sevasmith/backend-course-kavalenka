import { INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  ResponseObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { buildOpenApiDocument } from '@/core/http/openapi';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { USER_ID_PATTERN } from './user-id';
import { UsersReadAuditInterceptor } from './users-read-audit.interceptor';
import { UsersReadThrottleGuard } from './users-read-throttle.guard';
import { UsersWriteAuditInterceptor } from './users-write-audit.interceptor';
import { UsersWriteThrottleGuard } from './users-write-throttle.guard';
import { UsersController } from './users.controller';
import { EmailChangeService } from './email-change.service';
import { UserPhotoService } from './user-photo.service';
import { UsersService } from './users.service';

/**
 * Builds the real OpenAPI document from `UsersController` (dependencies
 * mocked, no DB) and checks the contract the docs promise for 1.4.
 */
describe('Users OpenAPI document', () => {
  let app: INestApplication;
  let document: OpenAPIObject;

  beforeAll(async () => {
    const module = await Test.createTestingModule({
      controllers: [UsersController],
      providers: [
        { provide: UsersService, useValue: {} },
        { provide: RbacOwnershipService, useValue: {} },
        { provide: STORAGE_ADAPTER, useValue: {} },
        { provide: EmailChangeService, useValue: {} },
        { provide: UserPhotoService, useValue: {} },
        { provide: ConfigService, useValue: { get: () => '' } },
      ],
    })
      // Only the docs are built here; the guard and interceptor never run.
      .overrideGuard(UsersReadThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(UsersWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideInterceptor(UsersReadAuditInterceptor)
      .useValue({ intercept: () => undefined })
      .overrideInterceptor(UsersWriteAuditInterceptor)
      .useValue({ intercept: () => undefined })
      .compile();

    app = module.createNestApplication();
    await app.init();
    document = buildOpenApiDocument(app);
  });

  afterAll(() => app.close());

  const PROFILE = '/users/{userId}';
  const PHOTO = '/users/{userId}/photo';
  const EMAIL_CHANGE = '/users/{userId}/email-change';
  const EMAIL_CHANGE_RESEND = '/users/{userId}/email-change/resend';
  const EMAIL_CHANGE_CONFIRM = '/users/{userId}/email-change/confirm';

  const get = (path: string): OperationObject => {
    const found = document.paths[path]?.get;
    if (!found) throw new Error(`GET ${path} is not documented`);
    return found;
  };

  const response = (path: string, status: string) =>
    get(path).responses[status] as ResponseObject;

  it('documents the read routes, the profile PATCH, the email change and the photo upload (1.5)', () => {
    expect(Object.keys(document.paths).sort()).toEqual(
      [
        PROFILE,
        PHOTO,
        EMAIL_CHANGE,
        EMAIL_CHANGE_RESEND,
        EMAIL_CHANGE_CONFIRM,
      ].sort(),
    );
    expect(Object.keys(document.paths[EMAIL_CHANGE])).toEqual(['post']);
    expect(Object.keys(document.paths[EMAIL_CHANGE_RESEND])).toEqual(['post']);
    expect(Object.keys(document.paths[EMAIL_CHANGE_CONFIRM])).toEqual(['post']);
    expect(Object.keys(document.paths[PROFILE]).sort()).toEqual([
      'get',
      'patch',
    ]);
    expect(Object.keys(document.paths[PHOTO]).sort()).toEqual([
      'delete',
      'get',
      'put',
    ]);
  });

  it.each([PROFILE, PHOTO])('%s uses the access_token cookie', (path) => {
    expect(document.components?.securitySchemes?.access_token).toEqual({
      type: 'apiKey',
      in: 'cookie',
      name: 'access_token',
    });
    expect(get(path).security).toEqual([{ access_token: [] }]);
  });

  it.each([PROFILE, PHOTO])(
    '%s documents 200, 400, 401, 403, 404, 429 and 503',
    (path) => {
      expect(Object.keys(get(path).responses).sort()).toEqual(
        ['200', '400', '401', '403', '404', '429', '503'].sort(),
      );
    },
  );

  it.each([PROFILE, PHOTO])('%s names every error code', (path) => {
    const text = (status: string) => response(path, status).description;

    expect(text('400')).toContain('bad_request');
    expect(text('401')).toContain('invalid_session');
    expect(text('403')).toContain('permission_denied');
    expect(text('403')).toContain('users@read');
    expect(text('403')).toContain('ownership_denied');
    // Read routes: `CsrfGuard` does not check GET.
    expect(text('403')).not.toContain('csrf_rejected');
    expect(text('404')).toContain('not_found');
    expect(text('429')).toContain('rate_limit_exceeded');
    expect(text('429')).toContain('120/min');
    expect(text('503')).toContain('authorization_unavailable');
    expect(text('503')).toContain('service_unavailable');
  });

  it.each([PROFILE, PHOTO])('%s gives errors the shared JSON body', (path) => {
    for (const status of ['400', '401', '403', '404', '503']) {
      expect(response(path, status).content).toEqual({
        'application/json': {
          schema: { $ref: '#/components/schemas/ApiErrorResponseDto' },
        },
      });
    }
  });

  it.each([PROFILE, PHOTO])('%s documents the userId format', (path) => {
    const params = (get(path).parameters ?? []) as ParameterObject[];
    expect(params.map((p) => p.name)).toEqual(['userId']);
    expect(params[0]).toMatchObject({
      in: 'path',
      required: true,
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: 128,
        pattern: USER_ID_PATTERN.source,
      },
    });
  });

  it('returns the safe profile with exactly the seven public fields', () => {
    expect(response(PROFILE, '200').content).toEqual({
      'application/json': {
        schema: { $ref: '#/components/schemas/UserProfileResponse' },
      },
    });

    const schema = document.components?.schemas?.UserProfileResponse as {
      properties: Record<string, unknown>;
    };
    expect(Object.keys(schema.properties).sort()).toEqual(
      [
        'id',
        'email',
        'displayName',
        'photoUrl',
        'status',
        'createdAt',
        'updatedAt',
      ].sort(),
    );
  });

  it('returns the photo as image/webp with its headers', () => {
    const ok = response(PHOTO, '200');

    expect(ok.content).toEqual({
      'image/webp': { schema: { type: 'string', format: 'binary' } },
    });
    expect(Object.keys(ok.headers ?? {}).sort()).toEqual(
      ['Cache-Control', 'X-Content-Type-Options'].sort(),
    );
  });
});
