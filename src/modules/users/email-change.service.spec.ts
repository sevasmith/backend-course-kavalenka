import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';

import { ConfigService } from '@/core/config/config.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import { MailService } from '@/core/mail/mail.service';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import {
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';
import { EmailChangeAuditLogger } from './email-change-audit';
import { EmailChangeSendLimiter } from './email-change-send-limiter';
import { EmailChangeService } from './email-change.service';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

// Run the transactional methods directly: the transaction itself is
// covered by e2e tests.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
  // Read at import time by the RBAC services that UsersService imports.
  IsolationLevel: { REPEATABLE_READ: 'REPEATABLE READ' },
}));

describe('EmailChangeService', () => {
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const challengeId = '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41';
  const newEmail = 'new@example.com';

  let service: EmailChangeService;
  let config: Record<string, string>;
  let usersService: {
    findByIdForUpdate: jest.Mock;
    findByEmail: jest.Mock;
    changeEmailOrConflict: jest.Mock;
  };
  let challengeService: {
    findActiveForUserForUpdate: jest.Mock;
    findByIdForUpdate: jest.Mock;
    create: jest.Mock;
    rotateSecret: jest.Mock;
    consume: jest.Mock;
    secondsUntilResend: jest.Mock;
    buildMagicLinkToken: jest.Mock;
    isExpired: jest.Mock;
    secretMatches: jest.Mock;
    registerWrongOtp: jest.Mock;
    parseMagicLinkToken: jest.Mock;
  };
  let sendLimiter: { consume: jest.Mock };
  let audit: { record: jest.Mock };
  let mailService: {
    sendEmailChangeOtp: jest.Mock;
    sendEmailChangeMagicLink: jest.Mock;
  };

  const challengeWith = (
    fields: Partial<EmailChangeChallenge> = {},
  ): EmailChangeChallenge =>
    ({
      id: challengeId,
      userId,
      newEmail,
      method: EmailChangeChallengeMethod.OTP,
      consumedAt: null,
      consumedReason: null,
      ...fields,
    }) as EmailChangeChallenge;

  /** The HTTP status and body the client would get. */
  const caught = async (promise: Promise<unknown>) => {
    try {
      await promise;
    } catch (error) {
      if (error instanceof HttpException) {
        return { status: error.getStatus(), body: error.getResponse() };
      }
      throw error;
    }
    throw new Error('Expected an HttpException');
  };

  beforeEach(async () => {
    config = {
      EMAIL_CHANGE_METHOD: 'otp',
      EMAIL_CHANGE_CONFIRM_URL: 'https://app.example.com/confirm-email',
    };
    usersService = {
      findByIdForUpdate: jest.fn().mockResolvedValue({
        id: userId,
        email: 'old@example.com',
        status: UserStatus.ACTIVE,
      }),
      findByEmail: jest.fn().mockResolvedValue(null),
      changeEmailOrConflict: jest
        .fn()
        .mockResolvedValue({ id: userId, email: newEmail }),
    };
    challengeService = {
      findActiveForUserForUpdate: jest.fn().mockResolvedValue(null),
      findByIdForUpdate: jest.fn().mockResolvedValue(challengeWith()),
      create: jest.fn(
        (id: string, email: string, method: EmailChangeChallengeMethod) =>
          Promise.resolve({
            challenge: challengeWith({ userId: id, newEmail: email, method }),
            secret: '123456',
          }),
      ),
      rotateSecret: jest.fn((challenge: EmailChangeChallenge) =>
        Promise.resolve({ challenge, secret: '654321' }),
      ),
      consume: jest.fn().mockResolvedValue(undefined),
      secondsUntilResend: jest.fn().mockReturnValue(0),
      buildMagicLinkToken: jest.fn(
        (id: string, secret: string) => `${id}.${secret}`,
      ),
      isExpired: jest.fn().mockReturnValue(false),
      secretMatches: jest.fn().mockReturnValue(true),
      registerWrongOtp: jest.fn((challenge: EmailChangeChallenge) =>
        Promise.resolve({
          ...challenge,
          attempts: challenge.attempts + 1,
          consumedAt: challenge.attempts + 1 >= 5 ? new Date() : null,
        }),
      ),
      parseMagicLinkToken: jest.fn((token: string) => {
        const [id, secret] = token.split('.');
        return id === challengeId ? { challengeId: id, secret } : null;
      }),
    };
    sendLimiter = { consume: jest.fn().mockResolvedValue(undefined) };
    audit = { record: jest.fn() };
    mailService = {
      sendEmailChangeOtp: jest.fn().mockResolvedValue(undefined),
      sendEmailChangeMagicLink: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailChangeService,
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
        { provide: UsersService, useValue: usersService },
        { provide: EmailChangeChallengeService, useValue: challengeService },
        { provide: MailService, useValue: mailService },
        { provide: EmailChangeSendLimiter, useValue: sendLimiter },
        { provide: EmailChangeAuditLogger, useValue: audit },
      ],
    }).compile();

    service = module.get(EmailChangeService);
  });

  describe('start', () => {
    it('creates a challenge, sends the OTP to the new email, returns 202 fields', async () => {
      const result = await service.start(userId, newEmail);

      expect(challengeService.create).toHaveBeenCalledWith(
        userId,
        newEmail,
        'otp',
      );
      expect(mailService.sendEmailChangeOtp).toHaveBeenCalledWith(
        newEmail,
        '123456',
      );
      expect(result).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
    });

    it('sends a magic link with the token in the fragment', async () => {
      config.EMAIL_CHANGE_METHOD = 'magic_link';

      await service.start(userId, newEmail);

      expect(mailService.sendEmailChangeMagicLink).toHaveBeenCalledWith(
        newEmail,
        `https://app.example.com/confirm-email#${challengeId}.123456`,
      );
    });

    it('locks the user before the challenge', async () => {
      await service.start(userId, newEmail);

      expect(
        usersService.findByIdForUpdate.mock.invocationCallOrder[0],
      ).toBeLessThan(
        challengeService.findActiveForUserForUpdate.mock.invocationCallOrder[0],
      );
    });

    it('consumes the previous challenge as replaced before creating', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith({ id: 'old' }),
      );

      await service.start(userId, newEmail);

      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'old' }),
        EmailChangeChallengeConsumedReason.REPLACED,
      );
      expect(challengeService.consume.mock.invocationCallOrder[0]).toBeLessThan(
        challengeService.create.mock.invocationCallOrder[0],
      );
    });

    it('answers 429 with the remaining time inside the pause', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );
      challengeService.secondsUntilResend.mockReturnValue(42);

      const { status, body } = await caught(service.start(userId, newEmail));

      expect(status).toBe(429);
      expect(body).toMatchObject({ details: { retryAfterSeconds: 42 } });
      expect(challengeService.consume).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
      expect(mailService.sendEmailChangeOtp).not.toHaveBeenCalled();
      // The pause wins: a refused request doesn't spend an hourly email.
      expect(sendLimiter.consume).not.toHaveBeenCalled();
    });

    it('takes one email from the hourly limit before any write', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );

      await service.start(userId, newEmail);

      expect(sendLimiter.consume).toHaveBeenCalledWith(userId);
      expect(sendLimiter.consume.mock.invocationCallOrder[0]).toBeLessThan(
        challengeService.consume.mock.invocationCallOrder[0],
      );
    });

    it('answers 429 after the hourly limit and writes nothing', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );
      sendLimiter.consume.mockRejectedValue(rateLimitExceeded(600));

      const { status, body } = await caught(service.start(userId, newEmail));

      expect(status).toBe(429);
      expect(body).toMatchObject({
        code: 'rate_limit_exceeded',
        details: { retryAfterSeconds: 600 },
      });
      expect(challengeService.consume).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
      expect(mailService.sendEmailChangeOtp).not.toHaveBeenCalled();
    });

    it('answers 409 for the current address, before touching challenges', async () => {
      const { status } = await caught(service.start(userId, 'old@example.com'));

      expect(status).toBe(409);
      expect(sendLimiter.consume).not.toHaveBeenCalled();
      expect(
        challengeService.findActiveForUserForUpdate,
      ).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
    });

    it('answers 409 for an address another user has', async () => {
      usersService.findByEmail.mockResolvedValue({ id: 'someone-else' });

      const { status } = await caught(service.start(userId, newEmail));

      expect(status).toBe(409);
      expect(usersService.findByEmail).toHaveBeenCalledWith(newEmail);
      expect(challengeService.create).not.toHaveBeenCalled();
      expect(mailService.sendEmailChangeOtp).not.toHaveBeenCalled();
    });

    it('answers 401 when the user is no longer active', async () => {
      usersService.findByIdForUpdate.mockResolvedValue({
        id: userId,
        status: UserStatus.BLOCKED,
      });

      const { status } = await caught(service.start(userId, newEmail));

      expect(status).toBe(401);
      expect(challengeService.create).not.toHaveBeenCalled();
    });

    it('answers 503 and sends nothing when the transaction fails', async () => {
      challengeService.create.mockRejectedValue(new Error('db down'));

      const { status } = await caught(service.start(userId, newEmail));

      expect(status).toBe(503);
      expect(mailService.sendEmailChangeOtp).not.toHaveBeenCalled();
    });

    it('answers 503 with safe fields and no secret when SMTP fails', async () => {
      mailService.sendEmailChangeOtp.mockRejectedValue(new Error('smtp'));

      const { status, body } = await caught(service.start(userId, newEmail));

      expect(status).toBe(503);
      expect(body).toMatchObject({
        details: {
          confirmationRequired: true,
          method: 'otp',
          challengeId,
          retryAfterSeconds: 60,
        },
      });
      expect(JSON.stringify(body)).not.toContain('123456');
      expect(JSON.stringify(body)).not.toContain(newEmail);
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'email_failed', challengeId }),
      );
    });

    it('logs created and email_sent, never the address or the secret', async () => {
      await service.start(userId, newEmail);

      const events = audit.record.mock.calls.map(
        ([event]: [{ event: string }]) => event.event,
      );
      expect(events).toEqual(['created', 'email_sent']);
      const logged = JSON.stringify(audit.record.mock.calls);
      expect(logged).not.toContain(newEmail);
      expect(logged).not.toContain('old@example.com');
      expect(logged).not.toContain('123456');
    });
  });

  describe('resend', () => {
    it('rotates the secret and sends it to the saved new email', async () => {
      const result = await service.resend(userId, challengeId);

      expect(challengeService.findByIdForUpdate).toHaveBeenCalledWith(
        challengeId,
        userId,
      );
      expect(challengeService.rotateSecret).toHaveBeenCalled();
      expect(mailService.sendEmailChangeOtp).toHaveBeenCalledWith(
        newEmail,
        '654321',
      );
      expect(result.challengeId).toBe(challengeId);
    });

    it('answers 400 for a missing or foreign challenge', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(null);

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(400);
    });

    it.each([
      [EmailChangeChallengeConsumedReason.REPLACED, 400],
      [EmailChangeChallengeConsumedReason.CONFIRMED, 400],
      [EmailChangeChallengeConsumedReason.USER_INACTIVE, 400],
      [EmailChangeChallengeConsumedReason.ATTEMPTS_EXHAUSTED, 429],
      [EmailChangeChallengeConsumedReason.ADMIN_OVERRIDE, 409],
      [EmailChangeChallengeConsumedReason.EMAIL_CONFLICT, 409],
    ])('answers a challenge consumed as %s with %i', async (reason, code) => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ consumedAt: new Date(), consumedReason: reason }),
      );

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(code);
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
    });

    it('answers 429 inside the pause', async () => {
      challengeService.secondsUntilResend.mockReturnValue(10);

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(429);
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
      expect(sendLimiter.consume).not.toHaveBeenCalled();
    });

    it('shares the hourly email limit with start', async () => {
      sendLimiter.consume.mockRejectedValue(rateLimitExceeded(600));

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(429);
      expect(sendLimiter.consume).toHaveBeenCalledWith(userId);
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
      expect(mailService.sendEmailChangeOtp).not.toHaveBeenCalled();
    });
  });

  describe('confirm', () => {
    const otp = { challengeId, code: '123456' };
    const consumedAs = (reason: EmailChangeChallengeConsumedReason) =>
      challengeWith({ consumedAt: new Date(), consumedReason: reason });

    it('changes the email, consumes as confirmed and returns the profile', async () => {
      const profile = await service.confirm(userId, otp);

      expect(usersService.changeEmailOrConflict).toHaveBeenCalledWith(
        userId,
        newEmail,
      );
      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.objectContaining({ id: challengeId }),
        EmailChangeChallengeConsumedReason.CONFIRMED,
      );
      expect(profile).toEqual({ id: userId, email: newEmail });
    });

    it('locks the user before the challenge, and looks it up by owner', async () => {
      await service.confirm(userId, otp);

      expect(challengeService.findByIdForUpdate).toHaveBeenCalledWith(
        challengeId,
        userId,
      );
      expect(
        usersService.findByIdForUpdate.mock.invocationCallOrder[0],
      ).toBeLessThan(
        challengeService.findByIdForUpdate.mock.invocationCallOrder[0],
      );
    });

    it('accepts the magic link form for a magic link challenge', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ method: EmailChangeChallengeMethod.MAGIC_LINK }),
      );

      await service.confirm(userId, { token: `${challengeId}.secret` });

      expect(challengeService.secretMatches).toHaveBeenCalledWith(
        expect.anything(),
        'secret',
      );
      expect(usersService.changeEmailOrConflict).toHaveBeenCalled();
    });

    it('a malformed token is a 400 without a database query', async () => {
      const { status } = await caught(
        service.confirm(userId, { token: 'not-a-token' }),
      );

      expect(status).toBe(400);
      expect(usersService.findByIdForUpdate).not.toHaveBeenCalled();
    });

    it.each([
      ['missing or foreign', () => null],
      [
        'sent with the other method',
        () => challengeWith({ method: EmailChangeChallengeMethod.MAGIC_LINK }),
      ],
    ])('a %s challenge is a 400', async (_name, found) => {
      challengeService.findByIdForUpdate.mockResolvedValue(found());

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(400);
      expect(usersService.changeEmailOrConflict).not.toHaveBeenCalled();
    });

    it.each([
      [EmailChangeChallengeConsumedReason.REPLACED, 400],
      [EmailChangeChallengeConsumedReason.CONFIRMED, 400],
      [EmailChangeChallengeConsumedReason.USER_INACTIVE, 400],
      [EmailChangeChallengeConsumedReason.ATTEMPTS_EXHAUSTED, 429],
      [EmailChangeChallengeConsumedReason.ADMIN_OVERRIDE, 409],
      [EmailChangeChallengeConsumedReason.EMAIL_CONFLICT, 409],
    ])('a challenge consumed as %s is a %i', async (reason, code) => {
      challengeService.findByIdForUpdate.mockResolvedValue(consumedAs(reason));

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(code);
      expect(challengeService.secretMatches).not.toHaveBeenCalled();
    });

    it('an expired challenge is a 400 without counting an attempt', async () => {
      challengeService.isExpired.mockReturnValue(true);

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).not.toHaveBeenCalled();
      expect(challengeService.secretMatches).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({ event: 'expired', challengeId }),
      );
    });

    it('a user no longer active: consumes as user_inactive and answers 401', async () => {
      usersService.findByIdForUpdate.mockResolvedValue({
        id: userId,
        status: UserStatus.BLOCKED,
      });

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(401);
      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.anything(),
        EmailChangeChallengeConsumedReason.USER_INACTIVE,
      );
      expect(usersService.changeEmailOrConflict).not.toHaveBeenCalled();
    });

    it('a wrong OTP is counted and answered with 400', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ attempts: 1 }),
      );

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).toHaveBeenCalled();
      expect(usersService.changeEmailOrConflict).not.toHaveBeenCalled();
      expect(audit.record).toHaveBeenCalledWith(
        expect.objectContaining({
          event: 'incorrect_entry',
          challengeId,
          method: 'otp',
          attempts: 2,
        }),
      );
    });

    it('the fifth wrong OTP is a 400 that says to start again', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ attempts: 4 }),
      );

      const { status, body } = await caught(service.confirm(userId, otp));

      expect(status).toBe(400);
      expect(body).toMatchObject({
        message: expect.stringMatching(/again/) as string,
      });
    });

    it('the fifth entry can still succeed', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ attempts: 4 }),
      );

      await expect(service.confirm(userId, otp)).resolves.toBeDefined();
    });

    it('a wrong magic link is a 400 without a counter', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ method: EmailChangeChallengeMethod.MAGIC_LINK }),
      );

      const { status } = await caught(
        service.confirm(userId, { token: `${challengeId}.wrong` }),
      );

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).not.toHaveBeenCalled();
    });

    it('a taken address: consumes as email_conflict and answers 409', async () => {
      usersService.changeEmailOrConflict.mockResolvedValue(null);

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(409);
      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.anything(),
        EmailChangeChallengeConsumedReason.EMAIL_CONFLICT,
      );
      expect(challengeService.consume).not.toHaveBeenCalledWith(
        expect.anything(),
        EmailChangeChallengeConsumedReason.CONFIRMED,
      );
    });

    it('a database failure is a 503', async () => {
      usersService.changeEmailOrConflict.mockRejectedValue(new Error('down'));

      const { status } = await caught(service.confirm(userId, otp));

      expect(status).toBe(503);
    });
  });
});
