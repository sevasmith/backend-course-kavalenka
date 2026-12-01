import {
  CallHandler,
  ExecutionContext,
  ForbiddenException,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import { PassThrough } from 'node:stream';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';

import { RbacPolicyUnavailableError } from '@/modules/rbac/rbac-policy-snapshot.service';
import {
  UsersReadAuditLogger,
  UsersReadUnavailableError,
} from './users-read-audit';
import {
  UsersReadAudit,
  UsersReadAuditInterceptor,
} from './users-read-audit.interceptor';

const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

class AuditedController {
  @UsersReadAudit('photo')
  findPhoto() {}

  unmarked() {}
}

function contextFor(
  handler: 'findPhoto' | 'unmarked',
  request: object,
  reply: object = { elapsedTime: 9.2 },
): ExecutionContext {
  return {
    getClass: () => AuditedController,
    getHandler: () => AuditedController.prototype[handler],
    switchToHttp: () => ({
      getRequest: () => request,
      getResponse: () => reply,
    }),
  } as unknown as ExecutionContext;
}

const succeeding: CallHandler = { handle: () => of('result') };
const failingWith = (error: unknown): CallHandler => ({
  handle: () => throwError(() => error),
});

describe('UsersReadAuditInterceptor', () => {
  let record: jest.Mock;
  let interceptor: UsersReadAuditInterceptor;

  const foreign = () =>
    contextFor('findPhoto', { user: { id: ALICE }, params: { userId: BOB } });
  const self = () =>
    contextFor('findPhoto', { user: { id: ALICE }, params: { userId: ALICE } });

  const run = (context: ExecutionContext, next: CallHandler) =>
    lastValueFrom(interceptor.intercept(context, next));

  beforeEach(() => {
    record = jest.fn();
    interceptor = new UsersReadAuditInterceptor(new Reflector(), {
      record,
    } as unknown as UsersReadAuditLogger);
  });

  it('logs a successful foreign read with the target and duration', async () => {
    await expect(run(foreign(), succeeding)).resolves.toBe('result');

    expect(record).toHaveBeenCalledWith({
      operation: 'photo',
      scope: 'foreign',
      actorUserId: ALICE,
      targetUserId: BOB,
      result: 200,
      reason: undefined,
      durationMs: 9,
    });
  });

  it('does not log a successful own read', async () => {
    await run(self(), succeeding);

    expect(record).not.toHaveBeenCalled();
  });

  it('logs ownership_denied without the target and rethrows', async () => {
    const error = new ForbiddenException();

    await expect(run(foreign(), failingWith(error))).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 403, targetUserId: undefined }),
    );
  });

  it('logs an RBAC outage in the ownership check without the target', async () => {
    const error = new RbacPolicyUnavailableError('rbac_snapshot');

    await expect(run(foreign(), failingWith(error))).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        result: 503,
        reason: 'rbac_snapshot',
        targetUserId: undefined,
      }),
    );
  });

  it('logs a 404 after admission with the target, own reads too', async () => {
    const error = new NotFoundException();

    await expect(run(self(), failingWith(error))).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({
        scope: 'self',
        targetUserId: ALICE,
        result: 404,
      }),
    );
  });

  it.each([['database'], ['storage'], ['photo_object_missing']] as const)(
    'logs a 503 with the reason %s and the target',
    async (reason) => {
      const error = new UsersReadUnavailableError(reason, 'x');

      await expect(run(foreign(), failingWith(error))).rejects.toBe(error);
      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ result: 503, reason, targetUserId: BOB }),
      );
    },
  );

  it('logs an unexpected error as 500', async () => {
    const error = new Error('boom');

    await expect(run(foreign(), failingWith(error))).rejects.toBe(error);
    expect(record).toHaveBeenCalledWith(
      expect.objectContaining({ result: 500 }),
    );
  });

  describe('a storage error while the photo is streamed', () => {
    let stream: PassThrough;
    let headersSent: boolean;

    const streamed = (userId: string) =>
      contextFor(
        'findPhoto',
        { user: { id: ALICE }, params: { userId } },
        {
          elapsedTime: 30.4,
          get raw() {
            return { headersSent };
          },
        },
      );
    const sendingTheFile: CallHandler = {
      handle: () => of(new StreamableFile(stream)),
    };
    const failMidStream = () => {
      // A listener stands in for Fastify's, so the error isn't unhandled.
      stream.on('error', () => {});
      stream.emit('error', new Error('socket hang up'));
    };

    beforeEach(() => {
      stream = new PassThrough();
      headersSent = true;
    });

    it('is logged as storage_stream with the status the client got', async () => {
      await run(streamed(BOB), sendingTheFile);
      record.mockClear(); // the foreign 200 line
      failMidStream();

      expect(record).toHaveBeenCalledWith({
        operation: 'photo',
        scope: 'foreign',
        actorUserId: ALICE,
        targetUserId: BOB,
        result: 200,
        reason: 'storage_stream',
        durationMs: 30,
      });
    });

    it('is logged for own reads too', async () => {
      await run(streamed(ALICE), sendingTheFile);
      failMidStream();

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'self', reason: 'storage_stream' }),
      );
    });

    it('is a 500 when it fails before the headers went out', async () => {
      headersSent = false;
      await run(streamed(ALICE), sendingTheFile);
      failMidStream();

      expect(record).toHaveBeenCalledWith(
        expect.objectContaining({ result: 500, reason: 'storage_stream' }),
      );
    });

    it('logs nothing extra when the stream ends normally', async () => {
      await run(streamed(ALICE), sendingTheFile);
      stream.end('webp-bytes');
      stream.resume();
      await new Promise((resolve) => stream.once('end', resolve));

      expect(record).not.toHaveBeenCalled();
    });
  });

  it('does nothing on a route without @UsersReadAudit()', async () => {
    const context = contextFor('unmarked', {
      user: { id: ALICE },
      params: { userId: BOB },
    });

    await run(context, succeeding);
    expect(record).not.toHaveBeenCalled();
  });
});
