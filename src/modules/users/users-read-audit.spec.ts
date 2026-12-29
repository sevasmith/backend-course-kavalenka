import { Logger } from '@nestjs/common';
import type { FastifyReply } from 'fastify';

import {
  elapsedMs,
  UsersReadAuditEvent,
  UsersReadAuditLogger,
} from './users-read-audit';

jest.mock('@/core/logging/request-context', () => ({
  currentRequestId: () => 'req-1',
}));

describe('UsersReadAuditLogger', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const audit = new UsersReadAuditLogger();

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  const base: UsersReadAuditEvent = {
    operation: 'profile',
    scope: 'foreign',
    actorUserId: ALICE,
    targetUserId: BOB,
    result: 200,
    durationMs: 7,
  };

  it('writes one line with the fields in a fixed order and the request id', () => {
    audit.record(base);

    expect(log).toHaveBeenCalledWith(
      `users.read operation=profile scope=foreign actorUserId=${ALICE} ` +
        `targetUserId=${BOB} result=200 durationMs=7 requestId=req-1`,
    );
  });

  it('leaves out fields that are not set', () => {
    audit.record({
      operation: 'photo',
      scope: 'self',
      actorUserId: ALICE,
      result: 429,
    });

    expect(warn).toHaveBeenCalledWith(
      `users.read operation=photo scope=self actorUserId=${ALICE} ` +
        'result=429 requestId=req-1',
    );
  });

  it.each([
    [200, () => log],
    [403, () => warn],
    [404, () => warn],
    [429, () => warn],
    [503, () => error],
  ])('picks the level from the result (%s)', (result, spy) => {
    audit.record({ ...base, result });

    expect(spy()).toHaveBeenCalledTimes(1);
  });

  it('logs a failure reason at error level even with a 200', () => {
    audit.record({ ...base, result: 200, reason: 'storage_stream' });

    expect(log).not.toHaveBeenCalled();
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('result=200 reason=storage_stream'),
    );
  });

  it('logs the reason of a 503', () => {
    audit.record({ ...base, result: 503, reason: 'photo_object_missing' });

    expect(error).toHaveBeenCalledWith(
      expect.stringContaining('result=503 reason=photo_object_missing'),
    );
  });

  it('copies no field it does not know, even if a caller passes one', () => {
    audit.record({
      ...base,
      email: 'bob@example.test',
      photoKey: 'photos/bob.webp',
    } as UsersReadAuditEvent);

    const [[line]] = log.mock.calls as [[string]];
    expect(line).not.toContain('bob@example.test');
    expect(line).not.toContain('photos/bob.webp');
  });
});

describe('elapsedMs', () => {
  it('rounds the Fastify reply time to whole milliseconds', () => {
    expect(elapsedMs({ elapsedTime: 12.6 } as FastifyReply)).toBe(13);
  });

  it('is undefined without a reply time', () => {
    expect(elapsedMs(undefined)).toBeUndefined();
    expect(elapsedMs({} as FastifyReply)).toBeUndefined();
  });
});
