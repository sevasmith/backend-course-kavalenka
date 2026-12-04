import { HttpException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { MailService } from '@/core/mail/mail.service';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import {
  DeletionChallengeConsumedReason,
  DeletionChallengeMethod,
} from './deletion-challenge.types';
import { DeletionJob } from './deletion-job.entity';
import { SelfDeletionService } from './self-deletion.service';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

// Run the transactional methods directly: the transaction itself is
// covered by e2e tests.
jest.mock('typeorm-transactional', () => ({
  Transactional: () => () => undefined,
  // Read at import time by the RBAC services that UsersService imports.
  IsolationLevel: { REPEATABLE_READ: 'REPEATABLE READ' },
}));

describe('SelfDeletionService', () => {
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';
  const challengeId = '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41';
  const email = 'user@example.com';

  let service: SelfDeletionService;
  let config: Record<string, string>;
  let usersService: { findByIdForUpdate: jest.Mock };
  let challengeService: {
    findActiveForUserForUpdate: jest.Mock;
    findByIdForUpdate: jest.Mock;
    create: jest.Mock;
    rotateSecret: jest.Mock;
    consume: jest.Mock;
    secondsUntilResend: jest.Mock;
    buildMagicLinkToken: jest.Mock;
  };
  let jobsRepository: { findOne: jest.Mock };
  let mailService: {
    sendDeletionOtp: jest.Mock;
    sendDeletionMagicLink: jest.Mock;
  };

  const challengeWith = (
    fields: Partial<DeletionChallenge> = {},
  ): DeletionChallenge =>
    ({
      id: challengeId,
      userId,
      method: DeletionChallengeMethod.OTP,
      consumedAt: null,
      consumedReason: null,
      ...fields,
    }) as DeletionChallenge;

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

  const noEmailSent = () => {
    expect(mailService.sendDeletionOtp).not.toHaveBeenCalled();
    expect(mailService.sendDeletionMagicLink).not.toHaveBeenCalled();
  };

  beforeEach(async () => {
    config = {
      DELETION_CONFIRMATION_METHOD: 'otp',
      DELETION_CONFIRM_URL: 'https://app.example.com/delete-account/confirm',
    };
    usersService = {
      findByIdForUpdate: jest
        .fn()
        .mockResolvedValue({ id: userId, email, status: UserStatus.ACTIVE }),
    };
    challengeService = {
      findActiveForUserForUpdate: jest.fn().mockResolvedValue(null),
      findByIdForUpdate: jest.fn().mockResolvedValue(challengeWith()),
      create: jest.fn((id: string, method: DeletionChallengeMethod) =>
        Promise.resolve({
          challenge: challengeWith({ userId: id, method }),
          secret: '123456',
        }),
      ),
      rotateSecret: jest.fn((challenge: DeletionChallenge) =>
        Promise.resolve({ challenge, secret: '654321' }),
      ),
      consume: jest.fn().mockResolvedValue(undefined),
      secondsUntilResend: jest.fn().mockReturnValue(0),
      buildMagicLinkToken: jest.fn(
        (id: string, secret: string) => `${id}.${secret}`,
      ),
    };
    jobsRepository = { findOne: jest.fn().mockResolvedValue(null) };
    mailService = {
      sendDeletionOtp: jest.fn().mockResolvedValue(undefined),
      sendDeletionMagicLink: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        SelfDeletionService,
        { provide: ConfigService, useValue: { get: (k: string) => config[k] } },
        { provide: UsersService, useValue: usersService },
        { provide: DeletionChallengeService, useValue: challengeService },
        { provide: MailService, useValue: mailService },
        { provide: getRepositoryToken(DeletionJob), useValue: jobsRepository },
      ],
    }).compile();

    service = module.get(SelfDeletionService);
  });

  describe('initiate', () => {
    it('creates a challenge, sends the OTP to the current email, returns 202 fields', async () => {
      const result = await service.initiate(userId);

      expect(challengeService.create).toHaveBeenCalledWith(userId, 'otp');
      expect(mailService.sendDeletionOtp).toHaveBeenCalledWith(email, '123456');
      expect(result).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
    });

    it('sends a magic link with the token in the fragment', async () => {
      config.DELETION_CONFIRMATION_METHOD = 'magic_link';

      const result = await service.initiate(userId);

      expect(mailService.sendDeletionMagicLink).toHaveBeenCalledWith(
        email,
        `https://app.example.com/delete-account/confirm#${challengeId}.123456`,
      );
      expect(result.method).toBe('magic_link');
    });

    it('never returns the secret or the email', async () => {
      const result = await service.initiate(userId);

      expect(JSON.stringify(result)).not.toContain('123456');
      expect(JSON.stringify(result)).not.toContain(email);
    });

    it('locks the user, then the challenge, then the job', async () => {
      await service.initiate(userId);

      const order = [
        usersService.findByIdForUpdate,
        challengeService.findActiveForUserForUpdate,
        jobsRepository.findOne,
      ].map((mock) => mock.mock.invocationCallOrder[0]);
      expect(order).toEqual([...order].sort((a, b) => a - b));
      expect(jobsRepository.findOne).toHaveBeenCalledWith({
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('answers 409 when a deletion job exists, without writes or email', async () => {
      jobsRepository.findOne.mockResolvedValue({ id: 'a'.repeat(32), userId });
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );

      const { status, body } = await caught(service.initiate(userId));

      expect(status).toBe(409);
      expect(body).toMatchObject({ code: 'conflict' });
      expect(challengeService.consume).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('answers 401 when the user is no longer active', async () => {
      usersService.findByIdForUpdate.mockResolvedValue({
        id: userId,
        email,
        status: UserStatus.BLOCKED,
      });

      const { status } = await caught(service.initiate(userId));

      expect(status).toBe(401);
      expect(challengeService.create).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('consumes the previous challenge as replaced before creating', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith({ id: 'old' }),
      );

      await service.initiate(userId);

      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'old' }),
        DeletionChallengeConsumedReason.REPLACED,
      );
      expect(challengeService.consume.mock.invocationCallOrder[0]).toBeLessThan(
        challengeService.create.mock.invocationCallOrder[0],
      );
    });

    it('answers 429 with the remaining time inside the 60 s pause', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );
      challengeService.secondsUntilResend.mockReturnValue(42);

      const { status, body } = await caught(service.initiate(userId));

      expect(status).toBe(429);
      expect(body).toMatchObject({
        code: 'rate_limit_exceeded',
        details: { retryAfterSeconds: 42 },
      });
      expect(challengeService.consume).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('answers 503 and sends nothing when the transaction fails', async () => {
      challengeService.create.mockRejectedValue(new Error('connection lost'));

      const { status, body } = await caught(service.initiate(userId));

      expect(status).toBe(503);
      expect(body).toMatchObject({ code: 'service_unavailable' });
      noEmailSent();
    });

    it('answers 503 with the safe challenge fields when SMTP fails', async () => {
      mailService.sendDeletionOtp.mockRejectedValue(new Error('ECONNREFUSED'));

      const { status, body } = await caught(service.initiate(userId));

      expect(status).toBe(503);
      expect(body).toMatchObject({
        code: 'service_unavailable',
        details: {
          confirmationRequired: true,
          method: 'otp',
          challengeId,
          retryAfterSeconds: 60,
        },
      });
      expect(JSON.stringify(body)).not.toContain('123456');
      expect(JSON.stringify(body)).not.toContain(email);
    });
  });

  describe('resend', () => {
    it('rotates the secret and sends it to the current email', async () => {
      const result = await service.resend(userId, challengeId);

      expect(challengeService.findByIdForUpdate).toHaveBeenCalledWith(
        challengeId,
        userId,
      );
      expect(challengeService.rotateSecret).toHaveBeenCalledWith(
        expect.objectContaining({ id: challengeId }),
      );
      expect(mailService.sendDeletionOtp).toHaveBeenCalledWith(email, '654321');
      expect(result).toEqual({
        confirmationRequired: true,
        method: 'otp',
        challengeId,
        expiresInSeconds: 600,
        resendAfterSeconds: 60,
      });
    });

    it('keeps the method of the challenge, not the current config', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ method: DeletionChallengeMethod.MAGIC_LINK }),
      );

      await service.resend(userId, challengeId);

      expect(mailService.sendDeletionMagicLink).toHaveBeenCalledWith(
        email,
        `https://app.example.com/delete-account/confirm#${challengeId}.654321`,
      );
      expect(mailService.sendDeletionOtp).not.toHaveBeenCalled();
    });

    it('locks the user before the challenge', async () => {
      await service.resend(userId, challengeId);

      expect(
        usersService.findByIdForUpdate.mock.invocationCallOrder[0],
      ).toBeLessThan(
        challengeService.findByIdForUpdate.mock.invocationCallOrder[0],
      );
    });

    it('answers 400 for a missing (or another user’s) challenge', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(null);

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(400);
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
      noEmailSent();
    });

    it.each([
      [DeletionChallengeConsumedReason.REPLACED, 400],
      [DeletionChallengeConsumedReason.CONFIRMED, 400],
      [DeletionChallengeConsumedReason.USER_INACTIVE, 400],
      [DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED, 429],
      [DeletionChallengeConsumedReason.JOB_EXISTS, 409],
    ])('answers a challenge consumed as %s with %i', async (reason, code) => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ consumedAt: new Date(), consumedReason: reason }),
      );

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(code);
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('answers 429 with the remaining time inside the 60 s pause', async () => {
      challengeService.secondsUntilResend.mockReturnValue(15);

      const { status, body } = await caught(
        service.resend(userId, challengeId),
      );

      expect(status).toBe(429);
      expect(body).toMatchObject({ details: { retryAfterSeconds: 15 } });
      expect(challengeService.rotateSecret).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('answers 401 when the user is no longer active', async () => {
      usersService.findByIdForUpdate.mockResolvedValue(null);

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(401);
      expect(challengeService.findByIdForUpdate).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('answers 503 and sends nothing when the transaction fails', async () => {
      challengeService.rotateSecret.mockRejectedValue(new Error('timeout'));

      const { status } = await caught(service.resend(userId, challengeId));

      expect(status).toBe(503);
      noEmailSent();
    });

    it('answers 503 with the safe challenge fields when SMTP fails', async () => {
      mailService.sendDeletionOtp.mockRejectedValue(new Error('ECONNREFUSED'));

      const { status, body } = await caught(
        service.resend(userId, challengeId),
      );

      expect(status).toBe(503);
      expect(body).toMatchObject({
        details: {
          confirmationRequired: true,
          method: 'otp',
          challengeId,
          retryAfterSeconds: 60,
        },
      });
    });
  });
});
