import { Logger } from '@nestjs/common';

import { EmailChangeAuditLogger } from './email-change-audit';
import {
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';

jest.mock('@/core/logging/request-context', () => ({
  currentRequestId: () => 'req-1',
}));

describe('EmailChangeAuditLogger', () => {
  const ALICE = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const CHALLENGE = '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41';

  let log: jest.SpyInstance;
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  const audit = new EmailChangeAuditLogger();

  beforeEach(() => {
    log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => {});
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => {});
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => {});
  });

  afterEach(() => jest.restoreAllMocks());

  it('writes challengeId, method, event and result', () => {
    audit.record({
      event: 'created',
      userId: ALICE,
      challengeId: CHALLENGE,
      method: EmailChangeChallengeMethod.OTP,
    });

    expect(log).toHaveBeenCalledWith(
      `users.email_change event=created result=success userId=${ALICE} ` +
        `challengeId=${CHALLENGE} method=otp requestId=req-1`,
    );
  });

  it('writes an incorrect entry as refused, with the attempt count', () => {
    audit.record({
      event: 'incorrect_entry',
      userId: ALICE,
      challengeId: CHALLENGE,
      method: EmailChangeChallengeMethod.OTP,
      reason: 'wrong_secret',
      attempts: 2,
    });

    expect(warn).toHaveBeenCalledWith(
      `users.email_change event=incorrect_entry result=refused ` +
        `userId=${ALICE} challengeId=${CHALLENGE} method=otp ` +
        'reason=wrong_secret attempts=2 requestId=req-1',
    );
  });

  it('writes the consumed reason, and leaves out a null one', () => {
    audit.record({
      event: 'rejected',
      userId: ALICE,
      reason: 'consumed',
      consumedReason: EmailChangeChallengeConsumedReason.REPLACED,
    });
    audit.record({
      event: 'rejected',
      userId: ALICE,
      reason: 'consumed',
      consumedReason: null,
    });

    expect(warn).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('consumedReason=replaced'),
    );
    expect(warn).toHaveBeenNthCalledWith(
      2,
      expect.not.stringContaining('consumedReason'),
    );
  });

  it.each([
    ['confirmed', 'log', 'success'],
    ['email_sent', 'log', 'success'],
    ['expired', 'warn', 'refused'],
    ['conflict', 'warn', 'refused'],
    ['rate_limited', 'warn', 'refused'],
    ['email_failed', 'error', 'failure'],
    ['unavailable', 'error', 'failure'],
  ] as const)('%s is logged at %s level as %s', (event, level, result) => {
    audit.record({ event, userId: ALICE });

    const spies = { log, warn, error };
    expect(spies[level]).toHaveBeenCalledWith(
      expect.stringContaining(`event=${event} result=${result} `),
    );
  });
});
