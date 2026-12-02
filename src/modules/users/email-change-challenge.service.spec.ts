import { createHmac } from 'node:crypto';

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import {
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';

describe('EmailChangeChallengeService', () => {
  const hmacKey = 'e'.repeat(32);
  const hmac = (secret: string) =>
    createHmac('sha256', hmacKey).update(secret).digest('hex');
  const challengeId = '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41';
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

  let service: EmailChangeChallengeService;
  let repository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };

  const challengeWith = (
    fields: Partial<EmailChangeChallenge>,
  ): EmailChangeChallenge =>
    ({ id: challengeId, userId, ...fields }) as EmailChangeChallenge;

  beforeEach(async () => {
    repository = {
      create: jest.fn((input: unknown) => input),
      save: jest.fn((input: object) =>
        Promise.resolve({ id: challengeId, ...input }),
      ),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    };
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        EmailChangeChallengeService,
        {
          provide: getRepositoryToken(EmailChangeChallenge),
          useValue: repository,
        },
        { provide: ConfigService, useValue: { get: jest.fn(() => hmacKey) } },
      ],
    }).compile();

    service = module.get(EmailChangeChallengeService);
  });

  describe('generateSecret', () => {
    it('creates a 6-digit OTP', () => {
      for (let i = 0; i < 50; i++) {
        expect(service.generateSecret(EmailChangeChallengeMethod.OTP)).toMatch(
          /^\d{6}$/,
        );
      }
    });

    it('creates a magic link secret of 32 bytes in base64url', () => {
      const secret = service.generateSecret(
        EmailChangeChallengeMethod.MAGIC_LINK,
      );

      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    });
  });

  it('hashes with HMAC-SHA256 and EMAIL_CHANGE_HMAC_KEY', () => {
    expect(service.hashSecret('123456')).toBe(hmac('123456'));
  });

  describe('create', () => {
    it('stores the HMAC, never the secret, with attempts = 0', async () => {
      const { challenge, secret } = await service.create(
        userId,
        'new@example.com',
        EmailChangeChallengeMethod.OTP,
      );

      expect(challenge).toMatchObject({
        userId,
        newEmail: 'new@example.com',
        method: EmailChangeChallengeMethod.OTP,
        secretHash: hmac(secret),
        attempts: 0,
      });
      expect(challenge.secretHash).not.toBe(secret);
      expect(challenge.lastSentAt).toBeInstanceOf(Date);
    });
  });

  describe('rotateSecret', () => {
    it('replaces the hash, moves last_sent_at and resets attempts', async () => {
      const old = challengeWith({
        method: EmailChangeChallengeMethod.MAGIC_LINK,
        newEmail: 'new@example.com',
        secretHash: hmac('old'),
        lastSentAt: new Date(Date.now() - 120_000),
        attempts: 3,
      });

      const { challenge, secret } = await service.rotateSecret(old);

      expect(secret).not.toBe('old');
      expect(challenge.secretHash).toBe(hmac(secret));
      expect(challenge.attempts).toBe(0);
      expect(challenge.lastSentAt.getTime()).toBeGreaterThan(
        old.lastSentAt.getTime(),
      );
      // Same method and address.
      expect(challenge.method).toBe(EmailChangeChallengeMethod.MAGIC_LINK);
      expect(challenge.newEmail).toBe('new@example.com');
      expect(repository.update).toHaveBeenCalledWith(challengeId, {
        secretHash: hmac(secret),
        lastSentAt: challenge.lastSentAt,
        attempts: 0,
      });
    });
  });

  it('consumes with a reason and a time', async () => {
    await service.consume(
      challengeWith({}),
      EmailChangeChallengeConsumedReason.REPLACED,
    );

    expect(repository.update).toHaveBeenCalledWith(challengeId, {
      consumedAt: expect.any(Date) as Date,
      consumedReason: EmailChangeChallengeConsumedReason.REPLACED,
    });
  });

  it('finds a challenge by id and owner, locked', async () => {
    await service.findByIdForUpdate(challengeId, userId);

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { id: challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('finds the open challenge of a user, locked', async () => {
    await service.findActiveForUserForUpdate(userId);

    expect(repository.findOne).toHaveBeenCalledWith({
      where: { userId, consumedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
  });

  it('builds the magic link token as challengeId.secret', () => {
    expect(service.buildMagicLinkToken(challengeId, 'abc')).toBe(
      `${challengeId}.abc`,
    );
  });

  describe('secondsUntilResend', () => {
    const now = new Date('2026-12-02T12:00:00Z');

    it('is the remaining pause, rounded up', () => {
      const challenge = challengeWith({
        lastSentAt: new Date(now.getTime() - 20_500),
      });
      expect(service.secondsUntilResend(challenge, now)).toBe(40);
    });

    it('is 0 at exactly 60 seconds and later', () => {
      expect(
        service.secondsUntilResend(
          challengeWith({ lastSentAt: new Date(now.getTime() - 60_000) }),
          now,
        ),
      ).toBe(0);
    });
  });
});
