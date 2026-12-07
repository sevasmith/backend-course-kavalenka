import { Logger } from '@nestjs/common';

import {
  DeletionAuditLogger,
  type DeletionAuditDetails,
} from './deletion-audit';

const requestId = jest.fn<string | undefined, []>();
jest.mock('@/core/logging/request-context', () => ({
  currentRequestId: () => requestId(),
}));

describe('DeletionAuditLogger', () => {
  const ALLOWED_KEYS = ['event', 'result', 'code', 'method', 'at', 'requestId'];
  const audit = new DeletionAuditLogger();

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  /** The first line written at `error` level. */
  const errorLine = (): string => (error.mock.calls[0] as [string])[0];

  /** The `key=value` keys of a line, after the event name. */
  const keysOf = (line: string): string[] =>
    line
      .split(' ')
      .slice(1)
      .map((pair) => pair.split('=')[0]);

  beforeEach(() => {
    requestId.mockReturnValue('req-1');
    jest.useFakeTimers({ now: new Date('2026-12-04T10:00:00.000Z') });
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('writes the event, the result, the code, the method, the time and the request id', () => {
    audit.record('self_accepted', { code: 'created', method: 'otp' });

    expect(log).toHaveBeenCalledWith(
      'users.deletion event=self_accepted result=success code=created ' +
        'method=otp at=2026-12-04T10:00:00.000Z requestId=req-1',
    );
  });

  it('leaves out the request id outside a request (the worker)', () => {
    requestId.mockReturnValue(undefined);

    audit.record('job_claimed');

    expect(log).toHaveBeenCalledWith(
      'users.deletion event=job_claimed result=success ' +
        'at=2026-12-04T10:00:00.000Z',
    );
  });

  it.each([
    ['job_retry', 'warn', 'retry'],
    ['key_conflict', 'warn', 'refused'],
    ['rate_limited', 'warn', 'refused'],
    ['job_failed', 'error', 'failure'],
    ['consistency_violation', 'error', 'failure'],
    ['user_deleted', 'log', 'success'],
  ] as const)('writes %s at %s level as %s', (event, level, result) => {
    audit.record(event);

    const spy = { log, warn, error }[level];
    expect(spy).toHaveBeenCalledWith(
      expect.stringContaining(`event=${event} result=${result} `),
    );
  });

  it('writes only the allowed keys, even when forbidden data is forced in', () => {
    const smuggled = {
      code: 'storage_unavailable',
      jobId: '0123456789abcdef0123456789abcdef',
      userId: '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d',
      email: 'user@example.com',
      tombstone: 'deleted.abc@example.invalid',
      ip: '203.0.113.7',
      reason: 'free text',
    } as unknown as DeletionAuditDetails;

    audit.record('job_failed', smuggled);

    const line = errorLine();
    expect(keysOf(line).every((key) => ALLOWED_KEYS.includes(key))).toBe(true);
    for (const value of [
      'abcdef',
      '9a8b7c6d',
      'user@example.com',
      'example.invalid',
      '203.0.113.7',
      'free text',
    ]) {
      expect(line).not.toContain(value);
    }
  });
});
