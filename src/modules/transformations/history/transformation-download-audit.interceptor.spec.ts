import { EventEmitter } from 'node:events';
import { PassThrough, Readable } from 'node:stream';

import {
  BadRequestException,
  CallHandler,
  ConflictException,
  ExecutionContext,
  NotFoundException,
  StreamableFile,
} from '@nestjs/common';
import { INTERCEPTORS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { lastValueFrom, of, throwError } from 'rxjs';

import { UsersReadUnavailableError } from '@/modules/users/users-read-audit';
import type {
  DownloadAuditEvent,
  TransformationStorageAuditLogger,
} from '../transformation-storage-audit.logger';
import { AdminTransformationDownloadController } from './admin-transformation-download.controller';
import { TransformationDownloadAuditInterceptor } from './transformation-download-audit.interceptor';
import { TransformationDownloadController } from './transformation-download.controller';
import { TransformationDownloadUnavailableError } from './transformation-download.service';

const ACTOR = '6f1c2a4e-1111-4222-8333-944455556666';
const TARGET = '0b9d3c1e-2222-4333-8444-a55566667777';
const ITEM = '0a1b2c3d-0000-4000-8000-00000000000f';

describe('TransformationDownloadAuditInterceptor', () => {
  // The real routes, so their `@TransformationDownloadAudit` is tested too.
  const HANDLERS = {
    self: TransformationDownloadController.prototype['downloadOwn'],
    admin: AdminTransformationDownloadController.prototype['downloadOfUser'],
  };
  type Scope = keyof typeof HANDLERS;

  let events: DownloadAuditEvent[];
  let response: EventEmitter & {
    destroyed: boolean;
    writableFinished: boolean;
  };
  let interceptor: TransformationDownloadAuditInterceptor;

  beforeEach(() => {
    events = [];
    response = Object.assign(new EventEmitter(), {
      destroyed: false,
      writableFinished: false,
    });
    interceptor = new TransformationDownloadAuditInterceptor(
      {
        record: (event: DownloadAuditEvent) => events.push(event),
      } as unknown as TransformationStorageAuditLogger,
      new Reflector(),
    );
  });

  const run = (
    handler: CallHandler,
    scope: Scope = 'self',
    actor: string | null = ACTOR,
  ) =>
    lastValueFrom(
      interceptor.intercept(
        {
          switchToHttp: () => ({
            getRequest: () => ({
              params: {
                itemId: ITEM.toUpperCase(),
                ...(scope === 'admin' ? { userId: TARGET } : {}),
              },
              user: actor ? { id: actor } : undefined,
            }),
            getResponse: () => ({ elapsedTime: 12.6, raw: response }),
          }),
          getHandler: () => HANDLERS[scope],
        } as unknown as ExecutionContext,
        handler,
      ),
    );

  const sending = (stream: Readable = new PassThrough()): CallHandler => ({
    handle: () => of(new StreamableFile(stream, { length: 19 })),
  });
  const failing = (error: unknown): CallHandler => ({
    handle: () => throwError(() => error),
  });

  const self = {
    action: 'download',
    scope: 'self',
    userId: ACTOR,
    transformationId: ITEM,
    durationMs: 13,
  };

  it.each(['self', 'admin'] as const)('is on the %s route', (scope) => {
    expect(
      Reflect.getMetadata(INTERCEPTORS_METADATA, HANDLERS[scope]),
    ).toContain(TransformationDownloadAuditInterceptor);
  });

  it('logs a success only after the whole file was sent', async () => {
    await run(sending());
    expect(events).toEqual([]);

    response.writableFinished = true;
    response.emit('close');
    expect(events).toEqual([{ ...self, size: 19, result: 'success' }]);
  });

  it('logs the admin as the actor and the target as the owner', async () => {
    await run(sending(), 'admin');
    response.writableFinished = true;
    response.emit('close');

    expect(events).toEqual([
      {
        ...self,
        scope: 'admin',
        actorUserId: ACTOR,
        userId: TARGET,
        size: 19,
        result: 'success',
      },
    ]);
  });

  it('logs aborted when the client leaves in the middle', async () => {
    await run(sending());
    response.emit('close');

    expect(events).toEqual([{ ...self, size: 19, result: 'aborted' }]);
  });

  it('logs aborted when the client left before the file was ready', async () => {
    response.destroyed = true;
    await run(sending());

    expect(events).toEqual([{ ...self, size: 19, result: 'aborted' }]);
  });

  it('logs a storage failure in the middle as an error', async () => {
    const stream = new PassThrough();
    await run(sending(stream));
    const failed = new Promise((resolve) => stream.once('close', resolve));
    stream.destroy(new Error('secret path'));
    await failed;
    response.emit('close');

    expect(events).toEqual([
      { ...self, size: 19, result: 'error', reason: 'storage_stream' },
    ]);
  });

  it.each([
    [new BadRequestException(), 'refused', 'invalid_params'],
    [new NotFoundException(), 'refused', 'not_found'],
    [new ConflictException(), 'refused', 'file_not_ready'],
    [
      new TransformationDownloadUnavailableError('object_missing'),
      'error',
      'object_missing',
    ],
    [new UsersReadUnavailableError('database', 'x'), 'error', 'target_lookup'],
    [new Error('secret path'), 'error', 'internal_error'],
  ])('passes %s on and logs %s %s', async (error, result, reason) => {
    await expect(run(failing(error))).rejects.toBe(error);

    expect(events).toEqual([{ ...self, size: undefined, result, reason }]);
  });

  it('logs nothing without an actor (the guards would have refused)', async () => {
    await run(sending(), 'self', null);
    response.emit('close');

    expect(events).toEqual([]);
  });
});
