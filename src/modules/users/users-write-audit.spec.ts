import { Logger } from '@nestjs/common';

import { UsersWriteAuditLogger } from './users-write-audit';
import { UserStatus } from './user.types';

jest.mock('@/core/logging/request-context', () => ({
  currentRequestId: () => 'req-1',
}));

describe('UsersWriteAuditLogger', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const BOB = '1c7a4d2f-8e3b-4d6c-af90-2b3c4d5e6f70';
  const JOB = '7d3e9a10-2b4c-4f6e-8a1b-9c0d1e2f3a4b';

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const audit = new UsersWriteAuditLogger();

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('writes the request outcome with the field names, never values', () => {
    audit.record({
      operation: 'profile_update',
      actorUserId: ALICE,
      targetUserId: BOB,
      fields: ['displayName', 'status'],
      result: 200,
      durationMs: 9,
    });

    expect(log).toHaveBeenCalledWith(
      `users.write operation=profile_update actorUserId=${ALICE} ` +
        `targetUserId=${BOB} fields=displayName,status result=200 ` +
        'durationMs=9 requestId=req-1',
    );
  });

  it('leaves out an empty field list and unset fields', () => {
    audit.record({
      operation: 'photo_clear',
      actorUserId: ALICE,
      fields: [],
      result: 403,
    });

    expect(warn).toHaveBeenCalledWith(
      `users.write operation=photo_clear actorUserId=${ALICE} ` +
        'result=403 requestId=req-1',
    );
  });

  it.each([
    [204, 'log'],
    [409, 'warn'],
    [429, 'warn'],
    [503, 'error'],
  ] as const)('result %i is logged at %s level', (result, level) => {
    audit.record({ operation: 'photo_replace', actorUserId: ALICE, result });

    const spies = { log, warn, error };
    expect(spies[level]).toHaveBeenCalledTimes(1);
  });

  it('writes a status change with the request id', () => {
    audit.change({
      event: 'status_changed',
      targetUserId: BOB,
      from: UserStatus.ACTIVE,
      to: UserStatus.BLOCKED,
    });

    expect(log).toHaveBeenCalledWith(
      `users.change event=status_changed targetUserId=${BOB} ` +
        'from=active to=blocked requestId=req-1',
    );
  });

  it('names the cleanup job of a photo change by id', () => {
    audit.change({
      event: 'photo_replaced',
      targetUserId: BOB,
      cleanupJobId: JOB,
    });

    expect(log).toHaveBeenCalledWith(
      `users.change event=photo_replaced targetUserId=${BOB} ` +
        `cleanupJobId=${JOB} requestId=req-1`,
    );
  });
});
