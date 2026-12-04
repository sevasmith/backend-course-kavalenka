import {
  ConflictException,
  HttpException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';

import { ConfigService } from '@/core/config/config.service';
import { MailService } from '@/core/mail/mail.service';
import { rateLimitExceeded } from '@/core/throttler/api-throttler.guard';
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import { DeletionAuditLogger } from './deletion-audit';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionChallengeSendLimiter } from './deletion-challenge-send-limiter';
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
  let record: jest.Mock;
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
    isExpired: jest.Mock;
    secretMatches: jest.Mock;
    registerWrongOtp: jest.Mock;
    parseMagicLinkToken: jest.Mock;
  };
  let policyChange: { lockPolicy: jest.Mock };
  let acceptance: { accept: jest.Mock };
  let jobsRepository: { findOne: jest.Mock };
  let sendLimiter: { consume: jest.Mock };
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
      isExpired: jest.fn().mockReturnValue(false),
      secretMatches: jest.fn().mockReturnValue(true),
      registerWrongOtp: jest.fn(),
      parseMagicLinkToken: jest.fn((token: string) => {
        const [id, secret] = token.split('.');
        return secret ? { challengeId: id, secret } : null;
      }),
    };
    policyChange = { lockPolicy: jest.fn().mockResolvedValue(undefined) };
    acceptance = { accept: jest.fn() };
    jobsRepository = { findOne: jest.fn().mockResolvedValue(null) };
    sendLimiter = { consume: jest.fn().mockResolvedValue(undefined) };
    record = jest.fn();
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
        { provide: RbacPolicyChangeService, useValue: policyChange },
        { provide: DeletionAcceptanceService, useValue: acceptance },
        { provide: DeletionChallengeSendLimiter, useValue: sendLimiter },
        { provide: getRepositoryToken(DeletionJob), useValue: jobsRepository },
        { provide: DeletionAuditLogger, useValue: { record } },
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
      expect(sendLimiter.consume).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('spends one email of the hourly budget before any write', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith({ id: 'old' }),
      );

      await service.initiate(userId);

      expect(sendLimiter.consume).toHaveBeenCalledWith(userId);
      expect(sendLimiter.consume.mock.invocationCallOrder[0]).toBeLessThan(
        challengeService.consume.mock.invocationCallOrder[0],
      );
    });

    it('answers 429 over the hourly budget, without writes or email', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );
      sendLimiter.consume.mockRejectedValue(rateLimitExceeded(1800));

      const { status, body } = await caught(service.initiate(userId));

      expect(status).toBe(429);
      expect(body).toMatchObject({
        code: 'rate_limit_exceeded',
        details: { retryAfterSeconds: 1800 },
      });
      expect(challengeService.consume).not.toHaveBeenCalled();
      expect(challengeService.create).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('spends nothing when the request is refused for another reason', async () => {
      jobsRepository.findOne.mockResolvedValue({ id: 'a'.repeat(32), userId });

      await caught(service.initiate(userId));

      expect(sendLimiter.consume).not.toHaveBeenCalled();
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
      expect(sendLimiter.consume).not.toHaveBeenCalled();
      noEmailSent();
    });

    it('spends one email of the shared hourly budget', async () => {
      await service.resend(userId, challengeId);

      expect(sendLimiter.consume).toHaveBeenCalledWith(userId);
      expect(sendLimiter.consume.mock.invocationCallOrder[0]).toBeLessThan(
        challengeService.rotateSecret.mock.invocationCallOrder[0],
      );
    });

    it('answers 429 over the hourly budget, without rotating or email', async () => {
      sendLimiter.consume.mockRejectedValue(rateLimitExceeded(600));

      const { status, body } = await caught(
        service.resend(userId, challengeId),
      );

      expect(status).toBe(429);
      expect(body).toMatchObject({
        code: 'rate_limit_exceeded',
        details: { retryAfterSeconds: 600 },
      });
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

  describe('findRepeat', () => {
    const jobId = '0123456789abcdef0123456789abcdef';

    it('no job with this key: null, the full chain goes on', async () => {
      await expect(service.findRepeat(userId, jobId)).resolves.toBeNull();
      expect(jobsRepository.findOne).toHaveBeenCalledWith({
        where: { id: jobId },
      });
    });

    it("the key is this user's job: returns it as it is now", async () => {
      const job = { id: jobId, userId, status: 'running' };
      jobsRepository.findOne.mockResolvedValue(job);

      await expect(service.findRepeat(userId, jobId)).resolves.toBe(job);
    });

    it("the key is another user's job: 409", async () => {
      jobsRepository.findOne.mockResolvedValue({
        id: jobId,
        userId: 'someone-else',
        status: 'queued',
      });

      const { status } = await caught(service.findRepeat(userId, jobId));
      expect(status).toBe(409);
    });

    it('database down: 503', async () => {
      jobsRepository.findOne.mockRejectedValue(new Error('timeout'));

      const { status } = await caught(service.findRepeat(userId, jobId));
      expect(status).toBe(503);
    });
  });

  describe('confirm', () => {
    const jobId = '0123456789abcdef0123456789abcdef';
    const otp = { challengeId, code: '123456' };
    const secret = 'a'.repeat(43);
    const link = { token: `${challengeId}.${secret}` };
    const newJob = { id: jobId, userId, status: 'queued' } as DeletionJob;

    beforeEach(() => {
      acceptance.accept.mockResolvedValue({ job: newJob, created: true });
    });

    const consumedWith = (reason: DeletionChallengeConsumedReason) =>
      expect(challengeService.consume).toHaveBeenCalledWith(
        expect.objectContaining({ id: challengeId }),
        reason,
      );

    it('OTP: locks policy → user → challenge, accepts, consumes as confirmed', async () => {
      const order: string[] = [];
      policyChange.lockPolicy.mockImplementation(() => order.push('policy'));
      usersService.findByIdForUpdate.mockImplementation(() => {
        order.push('user');
        return Promise.resolve({ id: userId, status: UserStatus.ACTIVE });
      });
      challengeService.findByIdForUpdate.mockImplementation(() => {
        order.push('challenge');
        return Promise.resolve(challengeWith());
      });
      acceptance.accept.mockImplementation(() => {
        order.push('accept');
        return Promise.resolve({ job: newJob, created: true });
      });

      await expect(service.confirm(userId, jobId, otp)).resolves.toBe(newJob);

      expect(order).toEqual(['policy', 'user', 'challenge', 'accept']);
      expect(challengeService.findByIdForUpdate).toHaveBeenCalledWith(
        challengeId,
        userId,
      );
      expect(challengeService.secretMatches).toHaveBeenCalledWith(
        expect.objectContaining({ id: challengeId }),
        '123456',
      );
      expect(acceptance.accept).toHaveBeenCalledWith(userId, jobId);
      consumedWith(DeletionChallengeConsumedReason.CONFIRMED);
    });

    it('magic link: splits the token and accepts', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ method: DeletionChallengeMethod.MAGIC_LINK }),
      );

      await expect(service.confirm(userId, jobId, link)).resolves.toBe(newJob);
      expect(challengeService.secretMatches).toHaveBeenCalledWith(
        expect.anything(),
        secret,
      );
    });

    it('a malformed token: 400 without a database query', async () => {
      const { status } = await caught(
        service.confirm(userId, jobId, { token: 'no-dot' }),
      );

      expect(status).toBe(400);
      expect(policyChange.lockPolicy).not.toHaveBeenCalled();
    });

    it.each([
      ['a missing challenge', () => null],
      [
        'the other method (link body for an OTP challenge)',
        () => challengeWith({ method: DeletionChallengeMethod.MAGIC_LINK }),
      ],
    ])('%s: 400, nothing accepted', async (_name, found) => {
      challengeService.findByIdForUpdate.mockResolvedValue(found());

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(400);
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('expired (TTL from last_sent_at): 400, counter untouched', async () => {
      challengeService.isExpired.mockReturnValue(true);

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).not.toHaveBeenCalled();
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it.each([
      [DeletionChallengeConsumedReason.REPLACED, 400],
      [DeletionChallengeConsumedReason.CONFIRMED, 400],
      [DeletionChallengeConsumedReason.USER_INACTIVE, 400],
      [DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED, 429],
    ])('consumed as %s: %i', async (reason, expected) => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ consumedAt: new Date(), consumedReason: reason }),
      );

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(expected);
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('same key committed concurrently: returns that job (202), challenge not rechecked', async () => {
      const committed = { id: jobId, userId, status: 'queued' };
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({
          consumedAt: new Date(),
          consumedReason: DeletionChallengeConsumedReason.CONFIRMED,
        }),
      );
      jobsRepository.findOne.mockResolvedValue(committed);

      await expect(service.confirm(userId, jobId, otp)).resolves.toBe(
        committed,
      );
      expect(jobsRepository.findOne).toHaveBeenCalledWith({
        where: { userId },
        lock: { mode: 'pessimistic_write' },
      });
      expect(challengeService.secretMatches).not.toHaveBeenCalled();
      expect(acceptance.accept).not.toHaveBeenCalled();
      expect(challengeService.consume).not.toHaveBeenCalled();
    });

    it("consumed as job_exists: the user's existing job (202), no new acceptance", async () => {
      const existing = { id: 'f'.repeat(32), userId, status: 'running' };
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({
          consumedAt: new Date(),
          consumedReason: DeletionChallengeConsumedReason.JOB_EXISTS,
        }),
      );
      jobsRepository.findOne.mockResolvedValue(existing);

      await expect(service.confirm(userId, jobId, otp)).resolves.toBe(existing);
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('user no longer active: consumes as user_inactive, 401, secret not checked', async () => {
      usersService.findByIdForUpdate.mockResolvedValue({
        id: userId,
        status: UserStatus.BLOCKED,
      });

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(401);
      consumedWith(DeletionChallengeConsumedReason.USER_INACTIVE);
      expect(challengeService.secretMatches).not.toHaveBeenCalled();
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('wrong OTP: counted, 400', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.registerWrongOtp.mockResolvedValue(
        challengeWith({ attempts: 1 }),
      );

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).toHaveBeenCalled();
      expect(acceptance.accept).not.toHaveBeenCalled();
    });

    it('fifth wrong OTP: still 400 (it consumes the challenge; the next one is 429)', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.registerWrongOtp.mockResolvedValue(
        challengeWith({
          attempts: 5,
          consumedAt: new Date(),
          consumedReason: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
        }),
      );

      const { status, body } = await caught(
        service.confirm(userId, jobId, otp),
      );

      expect(status).toBe(400);
      expect(body).toMatchObject({ code: 'bad_request' });
    });

    it('wrong magic link: 400 without a counter', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({ method: DeletionChallengeMethod.MAGIC_LINK }),
      );
      challengeService.secretMatches.mockReturnValue(false);

      const { status } = await caught(service.confirm(userId, jobId, link));

      expect(status).toBe(400);
      expect(challengeService.registerWrongOtp).not.toHaveBeenCalled();
    });

    it('the user already has a job: consumes as job_exists, returns that job', async () => {
      const existing = { id: 'f'.repeat(32), userId, status: 'failed' };
      acceptance.accept.mockResolvedValue({ job: existing, created: false });

      await expect(service.confirm(userId, jobId, otp)).resolves.toBe(existing);
      consumedWith(DeletionChallengeConsumedReason.JOB_EXISTS);
    });

    it('acceptance refuses (409, last rbac@manage holder): passes through, challenge not consumed', async () => {
      const conflict = new ConflictException('last rbac@manage');
      acceptance.accept.mockRejectedValue(conflict);

      await expect(service.confirm(userId, jobId, otp)).rejects.toBe(conflict);
      expect(challengeService.consume).not.toHaveBeenCalled();
    });

    it('transaction fails (rolled back): 503, challenge not consumed, so it can be confirmed again', async () => {
      acceptance.accept.mockRejectedValue(new Error('connection lost'));

      const { status, body } = await caught(
        service.confirm(userId, jobId, otp),
      );

      expect(status).toBe(503);
      expect(body).toMatchObject({ code: 'service_unavailable' });
      expect(challengeService.consume).not.toHaveBeenCalled();
    });

    it('erasers not ready (503 from the acceptance): passes through, challenge not consumed', async () => {
      const unavailable = new ServiceUnavailableException();
      acceptance.accept.mockRejectedValue(unavailable);

      await expect(service.confirm(userId, jobId, otp)).rejects.toBe(
        unavailable,
      );
      expect(challengeService.consume).not.toHaveBeenCalled();
    });
  });

  describe('audit', () => {
    const jobId = '0123456789abcdef0123456789abcdef';
    const otp = { challengeId, code: '123456' };
    const newJob = { id: jobId, userId, status: 'queued' } as DeletionJob;

    /** Nothing that identifies the user, the challenge or the job. */
    const expectNoIds = () => {
      const logged = JSON.stringify(record.mock.calls);
      for (const value of [userId, challengeId, jobId, email, '123456']) {
        expect(logged).not.toContain(value);
      }
    };

    it('initiate: replaced and created, after the commit', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith({ id: 'old' }),
      );

      await service.initiate(userId);

      expect(record.mock.calls).toEqual([
        ['challenge_consumed', { code: 'replaced' }],
        ['challenge_created', { method: 'otp' }],
      ]);
      expectNoIds();
    });

    it('resend: challenge_resent', async () => {
      await service.resend(userId, challengeId);

      expect(record.mock.calls).toEqual([
        ['challenge_resent', { method: 'otp' }],
      ]);
    });

    it('the 60 s pause: rate_limited resend_too_soon, nothing created', async () => {
      challengeService.findActiveForUserForUpdate.mockResolvedValue(
        challengeWith(),
      );
      challengeService.secondsUntilResend.mockReturnValue(42);

      await caught(service.initiate(userId));

      expect(record.mock.calls).toEqual([
        ['rate_limited', { code: 'resend_too_soon' }],
      ]);
    });

    it('SMTP failure: challenge_email_failed, never the error text', async () => {
      mailService.sendDeletionOtp.mockRejectedValue(new Error(email));

      await caught(service.initiate(userId));

      expect(record).toHaveBeenCalledWith('challenge_email_failed', {
        code: 'smtp_unavailable',
        method: 'otp',
      });
      expectNoIds();
    });

    it('findRepeat: idempotent_repeat, or key_conflict', async () => {
      jobsRepository.findOne.mockResolvedValueOnce(newJob);
      await service.findRepeat(userId, jobId);
      jobsRepository.findOne.mockResolvedValueOnce({
        ...newJob,
        userId: 'someone-else',
      });
      await caught(service.findRepeat(userId, jobId));

      expect(record.mock.calls).toEqual([
        ['idempotent_repeat'],
        ['key_conflict'],
      ]);
      expectNoIds();
    });

    it('confirm accepted: consumed, self_accepted, user_deleting', async () => {
      acceptance.accept.mockResolvedValue({ job: newJob, created: true });

      await service.confirm(userId, jobId, otp);

      expect(record.mock.calls).toEqual([
        ['challenge_consumed', { code: 'confirmed', method: 'otp' }],
        ['self_accepted', { code: 'created', method: 'otp' }],
        ['user_deleting'],
      ]);
      expectNoIds();
    });

    it('wrong OTP: challenge_incorrect_entry', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.registerWrongOtp.mockResolvedValue(
        challengeWith({ attempts: 1 }),
      );

      await caught(service.confirm(userId, jobId, otp));

      expect(record.mock.calls).toEqual([
        ['challenge_incorrect_entry', { code: 'wrong_secret', method: 'otp' }],
      ]);
    });

    it('fifth wrong OTP: incorrect entry and consumed as attempts_exhausted', async () => {
      challengeService.secretMatches.mockReturnValue(false);
      challengeService.registerWrongOtp.mockResolvedValue(
        challengeWith({
          attempts: 5,
          consumedAt: new Date(),
          consumedReason: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
        }),
      );

      await caught(service.confirm(userId, jobId, otp));

      expect(record.mock.calls).toEqual([
        [
          'challenge_incorrect_entry',
          { code: 'attempts_exhausted', method: 'otp' },
        ],
        ['challenge_consumed', { code: 'attempts_exhausted', method: 'otp' }],
      ]);
    });

    it('expired: challenge_expired', async () => {
      challengeService.isExpired.mockReturnValue(true);

      await caught(service.confirm(userId, jobId, otp));

      expect(record.mock.calls).toEqual([
        ['challenge_expired', { method: 'otp' }],
      ]);
    });

    it('a job_exists challenge without a job: consistency_violation', async () => {
      challengeService.findByIdForUpdate.mockResolvedValue(
        challengeWith({
          consumedAt: new Date(),
          consumedReason: DeletionChallengeConsumedReason.JOB_EXISTS,
        }),
      );

      const { status } = await caught(service.confirm(userId, jobId, otp));

      expect(status).toBe(503);
      expect(record.mock.calls).toEqual([
        ['consistency_violation', { code: 'challenge_without_job' }],
      ]);
    });

    it('a rolled-back confirm logs nothing', async () => {
      acceptance.accept.mockRejectedValue(new Error('connection lost'));

      await caught(service.confirm(userId, jobId, otp));

      expect(record).not.toHaveBeenCalled();
    });
  });
});
