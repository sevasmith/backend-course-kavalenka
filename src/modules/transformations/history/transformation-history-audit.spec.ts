import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { UsersReadUnavailableError } from '@/modules/users/users-read-audit';
import { TransformationType } from '../transformation.types';
import type { TransformerRegistry } from '../transformer.registry';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import {
  TransformationHistoryAuditEvent,
  TransformationHistoryAuditLogger,
  TransformationHistoryScope,
  TransformationHistoryScopeOf,
  usedFilterNames,
} from './transformation-history-audit';
import { TransformationHistoryAuditInterceptor } from './transformation-history-audit.interceptor';
import { TransformationHistoryCursorUnavailableError } from './transformation-history-cursor';
import { TransformationHistoryController } from './transformation-history.controller';
import { TransformationHistoryUnavailableError } from './transformation-history.service';

const ACTOR = '6f1c2a4e-1111-4222-8333-944455556666';
const TARGET = '0b9d3c1e-2222-4333-8444-a55566667777';
const CURSOR = 'eyJ2IjoxLCJzZWNyZXQiOnRydWV9.c2lnbmF0dXJl';
const NEXT_CURSOR = 'bmV4dA.bmV4dHNpZ25hdHVyZQ';

describe('usedFilterNames', () => {
  it('lists the filters sent, in canonical order, without cursor and limit', () => {
    expect(
      usedFilterNames({
        status: 'error',
        cursor: CURSOR,
        limit: '5',
        type: 'file',
        createdAtTo: '2026-01-01T00:00:00Z',
      }),
    ).toBe('type,status,createdAtTo');
  });

  it('never writes a name outside the allowlist', () => {
    expect(usedFilterNames({ 'evil\nname': '1', type: 'image' })).toBe('type');
  });

  it('is undefined with no filters', () => {
    expect(usedFilterNames({ cursor: CURSOR, limit: '5' })).toBeUndefined();
    expect(usedFilterNames({})).toBeUndefined();
    expect(usedFilterNames(undefined)).toBeUndefined();
  });
});

describe('TransformationHistoryAuditLogger', () => {
  const audit = new TransformationHistoryAuditLogger();
  const logger = audit['logger'];
  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    log = jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    warn = jest.spyOn(logger, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(logger, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it('writes an admin success as one line at log level', () => {
    audit.record({
      actorUserId: ACTOR,
      scope: 'admin',
      targetUserId: TARGET,
      result: 200,
      filters: 'type,status',
      limit: 20,
      itemCount: 7,
      durationMs: 14,
    });

    expect(log).toHaveBeenCalledWith(
      `transformations.history actorUserId=${ACTOR} scope=admin ` +
        `targetUserId=${TARGET} result=200 filters=type,status limit=20 ` +
        'itemCount=7 durationMs=14',
    );
  });

  it('logs 4xx as warn and 5xx as error', () => {
    audit.record({
      actorUserId: ACTOR,
      scope: 'self',
      result: 400,
      reason: 'invalid_cursor',
    });
    audit.record({
      actorUserId: ACTOR,
      scope: 'self',
      result: 503,
      reason: 'query_timeout',
    });

    expect(warn).toHaveBeenCalledWith(
      `transformations.history actorUserId=${ACTOR} scope=self result=400 reason=invalid_cursor`,
    );
    expect(error).toHaveBeenCalledWith(
      `transformations.history actorUserId=${ACTOR} scope=self result=503 reason=query_timeout`,
    );
  });
});

describe('TransformationHistoryAuditInterceptor', () => {
  // Stand-ins for the two routes, marked with their scope as the real ones.
  const HANDLERS: Record<TransformationHistoryScope, () => void> = {
    self: function ownHistory() {},
    admin: function userHistory() {},
  };
  TransformationHistoryScopeOf('self')(HANDLERS.self);
  TransformationHistoryScopeOf('admin')(HANDLERS.admin);

  const registry = {
    list: () => [
      { type: TransformationType.FILE, source: 'txt', target: 'md' },
      { type: TransformationType.IMAGE, source: 'png', target: 'webp' },
    ],
  } as unknown as TransformerRegistry;

  let events: TransformationHistoryAuditEvent[];
  let interceptor: TransformationHistoryAuditInterceptor;

  const contextFor = (
    query: Record<string, string>,
    scope: TransformationHistoryScope = 'self',
    userId: string | null = ACTOR,
  ) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          query,
          params: scope === 'admin' ? { userId: TARGET } : {},
          user: userId ? { id: userId } : undefined,
        }),
        getResponse: () => ({ elapsedTime: 12.6 }),
      }),
      getHandler: () => HANDLERS[scope],
    }) as unknown as ExecutionContext;

  const handlerReturning = (value: unknown): CallHandler => ({
    handle: () => of(value),
  });
  const handlerThrowing = (error: unknown): CallHandler => ({
    handle: () => throwError(() => error),
  });

  const runWith = (
    query: Record<string, string>,
    handler: CallHandler,
    scope: TransformationHistoryScope = 'self',
  ) =>
    lastValueFrom(
      interceptor.intercept(contextFor(query, scope), handler),
    ).catch(() => undefined);

  const withLogger = (audit: TransformationHistoryAuditLogger) =>
    new TransformationHistoryAuditInterceptor(audit, new Reflector(), registry);

  beforeEach(() => {
    events = [];
    interceptor = withLogger({
      record: (event: TransformationHistoryAuditEvent) => events.push(event),
    } as unknown as TransformationHistoryAuditLogger);
  });

  it('logs a Self success with filter names, the limit and the item count', async () => {
    await runWith(
      { cursor: CURSOR, type: 'file', status: 'success', limit: '5' },
      handlerReturning({ items: [{}, {}], nextCursor: NEXT_CURSOR }),
    );

    expect(events).toEqual([
      {
        actorUserId: ACTOR,
        scope: 'self',
        targetUserId: undefined,
        result: 200,
        filters: 'type,status',
        limit: 5,
        itemCount: 2,
        durationMs: 13,
      },
    ]);
  });

  it('logs an Admin success with the target and the default limit', async () => {
    await runWith(
      {},
      handlerReturning({ items: [], nextCursor: null }),
      'admin',
    );

    expect(events).toEqual([
      {
        actorUserId: ACTOR,
        scope: 'admin',
        targetUserId: TARGET,
        result: 200,
        filters: undefined,
        limit: 20,
        itemCount: 0,
        durationMs: 13,
      },
    ]);
  });

  it.each([
    [
      'a bad cursor',
      new BadRequestException(apiError(ErrorCode.INVALID_CURSOR, 'x')),
      { result: 400, reason: 'invalid_cursor' },
    ],
    [
      'a missing target',
      new NotFoundException(apiError(ErrorCode.NOT_FOUND, 'User not found')),
      { result: 404, reason: 'not_found' },
    ],
    [
      'a missing cursor key',
      new TransformationHistoryCursorUnavailableError('cursor_key'),
      { result: 503, reason: 'cursor_key' },
    ],
    [
      'a failed HMAC',
      new TransformationHistoryCursorUnavailableError('hmac'),
      { result: 503, reason: 'hmac' },
    ],
    [
      'a query timeout',
      new TransformationHistoryUnavailableError('query_timeout'),
      { result: 503, reason: 'query_timeout' },
    ],
    [
      'a database error',
      new TransformationHistoryUnavailableError('database'),
      { result: 503, reason: 'database' },
    ],
    [
      'a failed target lookup',
      new UsersReadUnavailableError('database', 'x'),
      { result: 503, reason: 'target_lookup' },
    ],
    ['an unexpected error', new Error(CURSOR), { result: 500 }],
  ])('logs %s by its safe category', async (_, error, expected) => {
    await runWith(
      { cursor: CURSOR, limit: '5', type: 'image' },
      handlerThrowing(error),
      'admin',
    );

    expect(events).toEqual([
      {
        actorUserId: ACTOR,
        scope: 'admin',
        targetUserId: TARGET,
        filters: 'type',
        limit: 5,
        durationMs: 13,
        reason: undefined,
        ...expected,
      },
    ]);
  });

  it('logs a refused query without a limit', async () => {
    await runWith(
      { limit: '500', status: 'nope' },
      handlerThrowing(
        new BadRequestException(['limit must be an integer from 1 to 100']),
      ),
    );

    expect(events).toEqual([
      expect.objectContaining({
        result: 400,
        reason: 'invalid_params',
        filters: 'status',
        limit: undefined,
      }),
    ]);
  });

  it('passes the error on unchanged', async () => {
    const error = new ForbiddenException();
    await expect(
      lastValueFrom(
        interceptor.intercept(contextFor({}), handlerThrowing(error)),
      ),
    ).rejects.toBe(error);
  });

  it('logs nothing without an actor (the guards would have refused)', async () => {
    await lastValueFrom(
      interceptor.intercept(
        contextFor({}, 'self', null),
        handlerReturning({ items: [], nextCursor: null }),
      ),
    );
    expect(events).toEqual([]);
  });

  it('never writes the cursor, filter values or the page into the log line', async () => {
    const lines: string[] = [];
    const logger = new TransformationHistoryAuditLogger();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(logger['logger'], level)
        .mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
    }
    interceptor = withLogger(logger);
    const query = {
      cursor: CURSOR,
      sourceFormat: 'png',
      createdAtFrom: '2026-01-01T00:00:00Z',
    };
    const page = {
      items: [{ id: 'item-1', sourceFormat: 'png', errorCode: 'secret_code' }],
      nextCursor: NEXT_CURSOR,
    };

    await runWith(query, handlerReturning(page), 'admin');
    await runWith(
      query,
      handlerThrowing(
        new BadRequestException(apiError(ErrorCode.INVALID_CURSOR, 'x')),
      ),
    );

    expect(lines).toHaveLength(2);
    for (const line of lines) {
      expect(line).not.toContain(CURSOR);
      expect(line).not.toContain(NEXT_CURSOR);
      expect(line).not.toContain('png');
      expect(line).not.toContain('2026-01-01');
      expect(line).not.toContain('item-1');
      expect(line).not.toContain('secret_code');
    }
    expect(lines[0]).toContain('filters=sourceFormat,createdAtFrom');

    jest.restoreAllMocks();
  });

  it.each([
    ['Self', TransformationHistoryController.prototype['ownHistory'] as object],
    [
      'Admin',
      AdminTransformationHistoryController.prototype['userHistory'] as object,
    ],
  ])('is on the %s route', (_name, handler) => {
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, handler)).toEqual([
      TransformationHistoryAuditInterceptor,
    ]);
  });
});
