import {
  BadRequestException,
  CallHandler,
  ExecutionContext,
  ForbiddenException,
} from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { lastValueFrom, of, throwError } from 'rxjs';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { AdminUsersController } from './admin-users.controller';
import { UserListCursorUnavailableError } from './user-list-cursor';
import { UserListUnavailableError } from './user-list.service';
import {
  UsersListAuditEvent,
  UsersListAuditLogger,
  usedParamNames,
} from './users-list-audit';
import { UsersListAuditInterceptor } from './users-list-audit.interceptor';

const ACTOR = '6f1c2a4e-1111-4222-8333-944455556666';
const Q = 'ann@secret.test';
const CURSOR = 'eyJ2IjoxfQ.c2lnbmF0dXJl';

describe('usedParamNames', () => {
  it('lists the names sent, in canonical order', () => {
    expect(
      usedParamNames({ order: 'asc', q: Q, cursor: CURSOR, searchBy: 'email' }),
    ).toBe('cursor,searchBy,q,order');
  });

  it('lists search and the dates by name only', () => {
    expect(
      usedParamNames({
        created_before: '2026-02-01T00:00:00Z',
        created_after: '2026-01-01T00:00:00Z',
        search: Q,
      }),
    ).toBe('search,created_after,created_before');
  });

  it('never writes a name outside the allowlist', () => {
    expect(usedParamNames({ 'evil\nname': '1', limit: '5' })).toBe('limit');
  });

  it('is undefined with no known parameters', () => {
    expect(usedParamNames({})).toBeUndefined();
    expect(usedParamNames({ foo: 'bar' })).toBeUndefined();
    expect(usedParamNames(undefined)).toBeUndefined();
  });
});

describe('UsersListAuditLogger', () => {
  const audit = new UsersListAuditLogger();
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

  it('writes a success as one line at log level', () => {
    audit.record({
      actorUserId: ACTOR,
      result: 200,
      params: 'limit,searchBy,q',
      searchBy: 'email',
      sort: 'createdAt',
      order: 'desc',
      pageLimit: 20,
      pageSize: 20,
      hasNext: true,
      durationMs: 14,
    });

    expect(log).toHaveBeenCalledWith(
      `users.list actorUserId=${ACTOR} result=200 params=limit,searchBy,q ` +
        'searchBy=email sort=createdAt order=desc pageLimit=20 pageSize=20 ' +
        'hasNext=true durationMs=14',
    );
  });

  it('logs 4xx as warn and 5xx as error', () => {
    audit.record({ actorUserId: ACTOR, result: 400, reason: 'invalid_cursor' });
    audit.record({ actorUserId: ACTOR, result: 503, reason: 'query_timeout' });

    expect(warn).toHaveBeenCalledWith(
      `users.list actorUserId=${ACTOR} result=400 reason=invalid_cursor`,
    );
    expect(error).toHaveBeenCalledWith(
      `users.list actorUserId=${ACTOR} result=503 reason=query_timeout`,
    );
  });

  it('writes a slow query as a warning with numbers only', () => {
    audit.slowQuery(812, 500);

    expect(warn).toHaveBeenCalledWith(
      'users.list.slow_query durationMs=812 thresholdMs=500',
    );
  });
});

describe('UsersListAuditInterceptor', () => {
  let events: UsersListAuditEvent[];
  let interceptor: UsersListAuditInterceptor;

  const contextFor = (
    query: Record<string, string>,
    userId: string | null = ACTOR,
  ) =>
    ({
      switchToHttp: () => ({
        getRequest: () => ({
          query,
          user: userId ? { id: userId } : undefined,
        }),
        getResponse: () => ({ elapsedTime: 12.6 }),
      }),
    }) as unknown as ExecutionContext;

  const handlerReturning = (value: unknown): CallHandler => ({
    handle: () => of(value),
  });
  const handlerThrowing = (error: unknown): CallHandler => ({
    handle: () => throwError(() => error),
  });

  const runWith = (query: Record<string, string>, handler: CallHandler) =>
    lastValueFrom(interceptor.intercept(contextFor(query), handler)).catch(
      () => undefined,
    );

  beforeEach(() => {
    events = [];
    interceptor = new UsersListAuditInterceptor({
      record: (event: UsersListAuditEvent) => events.push(event),
    } as unknown as UsersListAuditLogger);
  });

  it('logs a success with the normalized query and page facts, no values', async () => {
    const query = { cursor: CURSOR, searchBy: 'email', q: Q, status: 'active' };
    await runWith(
      query,
      handlerReturning({ items: [{}, {}], nextCursor: 'next.cursor' }),
    );

    expect(events).toEqual([
      {
        actorUserId: ACTOR,
        result: 200,
        params: 'cursor,searchBy,q,status',
        searchBy: 'email',
        sort: 'createdAt',
        order: 'desc',
        pageLimit: 20,
        pageSize: 2,
        hasNext: true,
        durationMs: 13,
      },
    ]);
  });

  it('logs the last page with hasNext=false', async () => {
    await runWith({}, handlerReturning({ items: [], nextCursor: null }));

    expect(events[0]).toMatchObject({ pageSize: 0, hasNext: false });
    expect(events[0].params).toBeUndefined();
    expect(events[0].searchBy).toBeUndefined();
  });

  it.each([
    [
      'a bad cursor',
      new BadRequestException(apiError(ErrorCode.INVALID_CURSOR, 'x')),
      { result: 400, reason: 'invalid_cursor' },
    ],
    [
      'bad parameters',
      new BadRequestException(['limit must be an integer from 1 to 100']),
      { result: 400, reason: 'invalid_params' },
    ],
    [
      'a missing cursor key',
      new UserListCursorUnavailableError('cursor_key'),
      { result: 503, reason: 'cursor_key' },
    ],
    [
      'a failed HMAC',
      new UserListCursorUnavailableError('hmac'),
      { result: 503, reason: 'hmac' },
    ],
    [
      'a query timeout',
      new UserListUnavailableError('query_timeout'),
      { result: 503, reason: 'query_timeout' },
    ],
    [
      'a database error',
      new UserListUnavailableError('database'),
      { result: 503, reason: 'database' },
    ],
    ['an unexpected error', new Error(Q), { result: 500 }],
  ])('logs %s by its safe category', async (_, error, expected) => {
    await runWith({ cursor: CURSOR, limit: '5' }, handlerThrowing(error));

    expect(events).toEqual([
      {
        actorUserId: ACTOR,
        params: 'cursor,limit',
        durationMs: 13,
        reason: undefined,
        ...expected,
      },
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
        contextFor({}, null),
        handlerReturning({ items: [], nextCursor: null }),
      ),
    );
    expect(events).toEqual([]);
  });

  it('never writes q, the cursor, an email or a name into the log line', async () => {
    const lines: string[] = [];
    const logger = new UsersListAuditLogger();
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(logger['logger'], level)
        .mockImplementation((line: unknown) => {
          lines.push(String(line));
        });
    }
    interceptor = new UsersListAuditInterceptor(logger);
    const query = { cursor: CURSOR, searchBy: 'displayName', q: 'Ann Lee' };
    const filters = {
      search: 'Ann Lee',
      created_after: '2026-01-01T00:00:00Z',
      created_before: '2026-02-01T00:00:00Z',
    };
    const page = {
      items: [{ email: 'ann@secret.test', displayName: 'Ann Lee' }],
      nextCursor: 'next.cursor',
    };

    await runWith(query, handlerReturning(page));
    await runWith(
      query,
      handlerThrowing(
        new BadRequestException(apiError(ErrorCode.INVALID_CURSOR, 'x')),
      ),
    );

    await runWith(filters, handlerReturning(page));

    expect(lines).toHaveLength(3);
    expect(lines[2]).toContain('params=search,created_after,created_before ');
    for (const line of lines) {
      expect(line).not.toContain('Ann');
      expect(line).not.toMatch(/2026-0[12]/);
      expect(line).not.toContain(CURSOR);
      expect(line).not.toContain('next.cursor');
      expect(line).not.toContain('secret');
    }
  });

  it('is on GET /admin/users', () => {
    const handler = AdminUsersController.prototype['list'];
    expect(Reflect.getMetadata(INTERCEPTORS_METADATA, handler)).toEqual([
      UsersListAuditInterceptor,
    ]);
  });
});
