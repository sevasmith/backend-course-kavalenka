import { INestApplication } from '@nestjs/common';
import type {
  OpenAPIObject,
  OperationObject,
  ParameterObject,
  RequestBodyObject,
  ResponseObject,
} from '@nestjs/swagger';
import { Test } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { CSRF_HEADER } from '@/core/http/csrf.guard';
import { buildOpenApiDocument } from '@/core/http/openapi';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import { RbacOwnershipService } from '@/modules/rbac/rbac-ownership.service';
import { USER_ID_PATTERN } from './user-id';
import { UsersReadAuditInterceptor } from './users-read-audit.interceptor';
import { DeletionStatusThrottleGuard } from './deletion-status-throttle.guard';
import { DELETION_RECEIPT_HEADER } from './deletion-status.service';
import { IDEMPOTENCY_KEY_HEADER } from './idempotency-key';
import { UsersReadThrottleGuard } from './users-read-throttle.guard';
import { UsersWriteAuditInterceptor } from './users-write-audit.interceptor';
import { UsersWriteThrottleGuard } from './users-write-throttle.guard';
import { UsersController } from './users.controller';
import { EmailChangeService } from './email-change.service';
import { RbacGuard } from '@/modules/rbac/rbac.guard';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import { DeletionStatusService } from './deletion-status.service';
import { SelfDeletionService } from './self-deletion.service';
import { UserPhotoService } from './user-photo.service';
import { UsersService } from './users.service';

/**
 * Builds the real OpenAPI document from `UsersController` (dependencies
 * mocked, no DB) and checks the contract the docs promise for 1.4 and 1.5.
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
        { provide: SelfDeletionService, useValue: {} },
        { provide: DeletionAcceptanceService, useValue: {} },
        { provide: DeletionStatusService, useValue: {} },
        { provide: RbacGuard, useValue: {} },
        { provide: ConfigService, useValue: { get: () => '' } },
      ],
    })
      // Only the docs are built here; the guard and interceptor never run.
      .overrideGuard(UsersReadThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(UsersWriteThrottleGuard)
      .useValue({ canActivate: () => true })
      .overrideGuard(DeletionStatusThrottleGuard)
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
  const DELETION_CHALLENGE = '/users/{userId}/deletion-challenge';
  const DELETION_CHALLENGE_RESEND = '/users/{userId}/deletion-challenge/resend';
  const DELETION_CONFIRM = '/users/{userId}/deletion-confirm';
  const DELETION_STATUS = '/users/{userId}/deletion-status';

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
        DELETION_CHALLENGE,
        DELETION_CHALLENGE_RESEND,
        DELETION_CONFIRM,
        DELETION_STATUS,
      ].sort(),
    );
    expect(Object.keys(document.paths[EMAIL_CHANGE])).toEqual(['post']);
    expect(Object.keys(document.paths[EMAIL_CHANGE_RESEND])).toEqual(['post']);
    expect(Object.keys(document.paths[EMAIL_CHANGE_CONFIRM])).toEqual(['post']);
    expect(Object.keys(document.paths[PROFILE]).sort()).toEqual([
      'delete',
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

  describe('changing routes (1.5)', () => {
    type Method = 'patch' | 'put' | 'delete' | 'post';
    const op = (method: Method, path: string): OperationObject => {
      const found = document.paths[path]?.[method];
      if (!found) throw new Error(`${method} ${path} is not documented`);
      return found;
    };
    const res = (method: Method, path: string, status: string) =>
      op(method, path).responses[status] as ResponseObject;
    const body = (method: Method, path: string) =>
      op(method, path).requestBody as RequestBodyObject;

    const PATCH: [Method, string] = ['patch', PROFILE];
    const PUT_PHOTO: [Method, string] = ['put', PHOTO];
    const DELETE_PHOTO: [Method, string] = ['delete', PHOTO];
    const START: [Method, string] = ['post', EMAIL_CHANGE];
    const RESEND: [Method, string] = ['post', EMAIL_CHANGE_RESEND];
    const CONFIRM: [Method, string] = ['post', EMAIL_CHANGE_CONFIRM];
    const ALL = [PATCH, PUT_PHOTO, DELETE_PHOTO, START, RESEND, CONFIRM];
    const ERROR_REF = {
      'application/json': {
        schema: { $ref: '#/components/schemas/ApiErrorResponseDto' },
      },
    };
    const PROFILE_REF = {
      'application/json': {
        schema: { $ref: '#/components/schemas/UserProfileResponse' },
      },
    };

    it.each(ALL)(
      '%s %s uses the cookie, the CSRF header and the userId format',
      (method, path) => {
        const operation = op(method, path);
        expect(operation.security).toEqual([{ access_token: [] }]);

        const params = (operation.parameters ?? []) as ParameterObject[];
        expect(params.map((p) => `${p.in}:${p.name}`).sort()).toEqual(
          [`header:${CSRF_HEADER}`, 'path:userId'].sort(),
        );
      },
    );

    it.each(ALL)(
      '%s %s names permission_denied, csrf_rejected and the write limits',
      (method, path) => {
        const forbidden = res(method, path, '403').description;
        expect(forbidden).toContain('permission_denied');
        expect(forbidden).toContain('users@update');
        expect(forbidden).toContain('ownership_denied');
        expect(forbidden).toContain('csrf_rejected');
        expect(forbidden).not.toContain('users@read');

        expect(res(method, path, '400').description).toContain('bad_request');
        expect(res(method, path, '401').description).toContain(
          'invalid_session',
        );
        expect(res(method, path, '429').description).toContain(
          'rate_limit_exceeded',
        );
        expect(res(method, path, '429').description).not.toContain('120/min');
        expect(res(method, path, '503').description).toContain(
          'authorization_unavailable',
        );
        expect(res(method, path, '503').description).toContain(
          'service_unavailable',
        );
      },
    );

    it.each([
      [
        ...PATCH,
        ['200', '400', '401', '403', '404', '409', '415', '429', '503'],
      ],
      [
        ...PUT_PHOTO,
        ['200', '400', '401', '403', '404', '409', '413', '415', '429', '503'],
      ],
      [
        ...DELETE_PHOTO,
        ['204', '400', '401', '403', '404', '409', '429', '503'],
      ],
      [...START, ['202', '400', '401', '403', '409', '415', '429', '503']],
      [...RESEND, ['202', '400', '401', '403', '409', '415', '429', '503']],
      [...CONFIRM, ['200', '400', '401', '403', '409', '415', '429', '503']],
    ] as [Method, string, string[]][])(
      '%s %s documents exactly its statuses',
      (method, path, statuses) => {
        expect(Object.keys(op(method, path).responses).sort()).toEqual(
          [...statuses].sort(),
        );
      },
    );

    it.each([PATCH, PUT_PHOTO, CONFIRM])(
      '%s %s returns the safe profile',
      (method, path) => {
        expect(res(method, path, '200').content).toEqual(PROFILE_REF);
      },
    );

    it('DELETE photo returns 204 without a body', () => {
      expect(res(...DELETE_PHOTO, '204').content).toBeUndefined();
      expect(body(...DELETE_PHOTO)).toBeUndefined();
    });

    it.each([START, RESEND])(
      '%s %s returns 202 with the challenge fields only',
      (method, path) => {
        expect(res(method, path, '202').content).toEqual({
          'application/json': {
            schema: { $ref: '#/components/schemas/EmailChangeAcceptedDto' },
          },
        });
        const schema = document.components?.schemas?.EmailChangeAcceptedDto as {
          properties: Record<string, unknown>;
        };
        expect(Object.keys(schema.properties).sort()).toEqual(
          [
            'confirmationRequired',
            'method',
            'challengeId',
            'expiresInSeconds',
            'resendAfterSeconds',
          ].sort(),
        );
      },
    );

    it.each([START, RESEND])(
      '%s %s documents the 503 after the commit with retryAfterSeconds',
      (method, path) => {
        expect(res(method, path, '503').content).toEqual({
          'application/json': {
            schema: {
              $ref: '#/components/schemas/EmailChangeUnavailableErrorDto',
            },
          },
        });
        const schema = document.components?.schemas
          ?.EmailChangeUnavailableErrorDto as {
          properties: Record<string, unknown>;
          required?: string[];
        };
        expect(Object.keys(schema.properties).sort()).toEqual(
          [
            'statusCode',
            'code',
            'message',
            'confirmationRequired',
            'method',
            'challengeId',
            'retryAfterSeconds',
          ].sort(),
        );
        expect(schema.required?.sort()).toEqual(
          ['statusCode', 'code', 'message'].sort(),
        );
      },
    );

    it('the Self-only routes say no *_any right opens them', () => {
      for (const [method, path] of [START, RESEND, CONFIRM]) {
        expect(res(method, path, '403').description).toContain(
          'whatever your rights',
        );
      }
    });

    it('PATCH says email and status need users@update_any', () => {
      expect(res(...PATCH, '403').description).toContain('users@update_any');
      expect(res(...PATCH, '409').description).toContain('rbac@manage');
      expect(res(...PATCH, '429').description).toContain('30 an hour');
    });

    it.each([PATCH, PUT_PHOTO, DELETE_PHOTO])(
      '%s %s gives errors the shared JSON body',
      (method, path) => {
        const statuses = Object.keys(op(method, path).responses).filter(
          (status) => Number(status) >= 400 && status !== '429',
        );
        for (const status of statuses) {
          expect(res(method, path, status).content).toEqual(ERROR_REF);
        }
      },
    );

    it('PATCH takes 1 to 3 fields of UpdateUserDto as JSON', () => {
      const schema = body(...PATCH).content['application/json'].schema;
      expect(schema).toEqual({
        allOf: [{ $ref: '#/components/schemas/UpdateUserDto' }],
        minProperties: 1,
        maxProperties: 3,
      });
      const dto = document.components?.schemas?.UpdateUserDto as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(dto.properties).sort()).toEqual(
        ['displayName', 'email', 'status'].sort(),
      );
      expect(dto.required ?? []).toEqual([]);
    });

    it('PUT photo takes multipart with one binary file field', () => {
      expect(body(...PUT_PHOTO).content).toEqual({
        'multipart/form-data': {
          schema: {
            type: 'object',
            required: ['file'],
            properties: { file: { type: 'string', format: 'binary' } },
          },
        },
      });
      expect(res(...PUT_PHOTO, '413').description).toContain(
        'payload_too_large',
      );
      expect(res(...PUT_PHOTO, '415').description).toContain(
        'unsupported_media_type',
      );
    });

    it('email change bodies are JSON: newEmail, then challengeId', () => {
      expect(body(...START).content).toEqual({
        'application/json': {
          schema: { $ref: '#/components/schemas/StartEmailChangeDto' },
        },
      });
      expect(body(...RESEND).content).toEqual({
        'application/json': {
          schema: { $ref: '#/components/schemas/ResendEmailChangeDto' },
        },
      });
    });

    it('confirm takes either {challengeId, code} or {token}', () => {
      const schema = body(...CONFIRM).content['application/json'].schema as {
        oneOf: { required: string[]; additionalProperties: boolean }[];
      };
      expect(schema.oneOf.map((form) => form.required)).toEqual([
        ['challengeId', 'code'],
        ['token'],
      ]);
      expect(schema.oneOf.every((form) => !form.additionalProperties)).toBe(
        true,
      );
    });
  });
  describe('deletion routes (1.6)', () => {
    type Method = 'post' | 'delete' | 'get';
    const op = (method: Method, path: string): OperationObject => {
      const found = document.paths[path]?.[method];
      if (!found) throw new Error(`${method} ${path} is not documented`);
      return found;
    };
    const res = (method: Method, path: string, status: string) =>
      op(method, path).responses[status] as ResponseObject;
    const text = (method: Method, path: string, status: string) =>
      res(method, path, status).description;
    const headers = (method: Method, path: string) =>
      ((op(method, path).parameters ?? []) as ParameterObject[])
        .filter((p) => p.in === 'header')
        .map((p) => p.name)
        .sort();

    const START: [Method, string] = ['post', DELETION_CHALLENGE];
    const RESEND: [Method, string] = ['post', DELETION_CHALLENGE_RESEND];
    const CONFIRM: [Method, string] = ['post', DELETION_CONFIRM];
    const ADMIN_DELETE: [Method, string] = ['delete', PROFILE];
    const STATUS: [Method, string] = ['get', DELETION_STATUS];
    const WRITES = [START, RESEND, CONFIRM, ADMIN_DELETE];
    const ALL = [...WRITES, STATUS];
    const ref = (name: string) => ({
      'application/json': { schema: { $ref: `#/components/schemas/${name}` } },
    });

    it.each([
      [...START, ['202', '400', '401', '403', '409', '429', '503']],
      [...RESEND, ['202', '400', '401', '403', '409', '415', '429', '503']],
      [...CONFIRM, ['202', '400', '401', '403', '409', '415', '429', '503']],
      [
        ...ADMIN_DELETE,
        ['202', '400', '401', '403', '404', '409', '429', '503'],
      ],
      [...STATUS, ['200', '400', '401', '403', '404', '429', '503']],
    ] as [Method, string, string[]][])(
      '%s %s documents exactly its statuses',
      (method, path, statuses) => {
        expect(Object.keys(op(method, path).responses).sort()).toEqual(
          [...statuses].sort(),
        );
      },
    );

    it.each(WRITES)(
      '%s %s needs the cookie and names users@delete and csrf_rejected',
      (method, path) => {
        expect(op(method, path).security).toEqual([{ access_token: [] }]);
        expect(text(method, path, '403')).toContain('permission_denied');
        expect(text(method, path, '403')).toContain('users@delete');
        expect(text(method, path, '403')).toContain('ownership_denied');
        expect(text(method, path, '403')).toContain('csrf_rejected');
        expect(text(method, path, '403')).not.toContain('users@update');
      },
    );

    it.each(ALL)('%s %s replaces the read texts', (method, path) => {
      expect(text(method, path, '400')).toContain('bad_request');
      expect(text(method, path, '429')).toContain('rate_limit_exceeded');
      expect(text(method, path, '429')).not.toContain('120/min');
      expect(text(method, path, '503')).toContain('service_unavailable');
      expect(text(method, path, '503')).toContain('authorization_unavailable');
    });

    it('the challenge routes: headers, bodies, 202 and the 503 after the commit', () => {
      expect(headers(...START)).toEqual([CSRF_HEADER]);
      expect(headers(...RESEND)).toEqual([CSRF_HEADER]);
      expect(op(...START).requestBody).toBeUndefined();
      expect((op(...RESEND).requestBody as RequestBodyObject).content).toEqual(
        ref('ResendDeletionChallengeDto'),
      );

      for (const route of [START, RESEND]) {
        expect(res(...route, '202').content).toEqual(
          ref('DeletionChallengeAcceptedDto'),
        );
        expect(res(...route, '503').content).toEqual(
          ref('DeletionChallengeUnavailableErrorDto'),
        );
        expect(text(...route, '401')).toContain('invalid_session');
        expect(text(...route, '409')).toContain('conflict');
        expect(text(...route, '429')).toContain('60-second pause');
        expect(text(...route, '429')).toContain('5 deletion emails');
      }
      expect(text(...RESEND, '429')).toContain('attempts_exhausted');

      const schema = document.components?.schemas
        ?.DeletionChallengeUnavailableErrorDto as {
        properties: Record<string, unknown>;
        required?: string[];
      };
      expect(Object.keys(schema.properties).sort()).toEqual(
        [
          'statusCode',
          'code',
          'message',
          'confirmationRequired',
          'method',
          'challengeId',
          'retryAfterSeconds',
        ].sort(),
      );
      expect(schema.required?.sort()).toEqual(
        ['statusCode', 'code', 'message'].sort(),
      );
    });

    it.each([
      [...CONFIRM, true] as const,
      // Without it the server generates the `jobId`.
      [...ADMIN_DELETE, false] as const,
    ])(
      '%s %s takes Idempotency-Key (required: %s) and returns the receipt',
      (method, path, required) => {
        expect(headers(method, path)).toEqual(
          [CSRF_HEADER, IDEMPOTENCY_KEY_HEADER].sort(),
        );
        const key = (op(method, path).parameters as ParameterObject[]).find(
          (p) => p.name === IDEMPOTENCY_KEY_HEADER,
        );
        expect(key).toMatchObject({
          in: 'header',
          required,
          schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
        });
        expect(text(method, path, '400')).toContain(IDEMPOTENCY_KEY_HEADER);
        expect(text(method, path, '400').includes('is missing')).toBe(required);
        expect(res(method, path, '202').content).toEqual(
          ref('DeletionAcceptedDto'),
        );
        expect(text(method, path, '409')).toContain(IDEMPOTENCY_KEY_HEADER);
        expect(text(method, path, '409')).toContain('rbac@manage');
      },
    );

    it('confirm takes either {challengeId, code} or {token}', () => {
      const body = op(...CONFIRM).requestBody as RequestBodyObject;
      const schema = body.content['application/json'].schema as {
        oneOf: { required: string[]; additionalProperties?: boolean }[];
      };
      expect(schema.oneOf.map((form) => form.required)).toEqual([
        ['challengeId', 'code'],
        ['token'],
      ]);
      // Unknown fields are stripped, not a 400: the schema must allow them.
      expect(
        schema.oneOf.some((form) => form.additionalProperties === false),
      ).toBe(false);
      expect(text(...CONFIRM, '401')).toContain('user_inactive');
      expect(text(...CONFIRM, '429')).toContain('attempts_exhausted');
    });

    it('admin DELETE refuses your own id and has no body', () => {
      expect(op(...ADMIN_DELETE).requestBody).toBeUndefined();
      expect(text(...ADMIN_DELETE, '403')).toContain(
        'self_confirmation_required',
      );
      expect(text(...ADMIN_DELETE, '404')).toContain('not_found');
    });

    it('status: the receipt header needs no cookie, 60 per IP a minute', () => {
      // Either the cookie (Admin branch) or nothing (Self branch, receipt).
      expect(op(...STATUS).security).toEqual([{ access_token: [] }, {}]);
      expect(headers(...STATUS)).toEqual([DELETION_RECEIPT_HEADER]);
      const receipt = (op(...STATUS).parameters as ParameterObject[]).find(
        (p) => p.name === DELETION_RECEIPT_HEADER,
      );
      expect(receipt).toMatchObject({
        in: 'header',
        required: false,
        schema: { type: 'string', pattern: '^[0-9a-f]{32}$' },
      });
      expect(res(...STATUS, '200').content).toEqual(ref('DeletionStatusDto'));
      expect(text(...STATUS, '401')).toContain('Admin branch only');
      expect(text(...STATUS, '403')).toContain('users@delete_any');
      expect(text(...STATUS, '404')).toContain(DELETION_RECEIPT_HEADER);
      expect(text(...STATUS, '429')).toContain('60 requests a minute');
    });
  });
});
