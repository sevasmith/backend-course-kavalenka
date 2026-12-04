import { createHmac, timingSafeEqual } from 'node:crypto';

import { Test, TestingModule } from '@nestjs/testing';
import { getRepositoryToken } from '@nestjs/typeorm';
import { IsNull } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import {
  DELETION_CHALLENGE_MAX_ATTEMPTS,
  DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
  DELETION_CHALLENGE_TTL_SECONDS,
  DeletionChallengeConsumedReason,
  DeletionChallengeMethod,
} from './deletion-challenge.types';

// The real crypto, with `timingSafeEqual` wrapped so a test can see that
// the secret check uses the constant-time compare.
jest.mock('node:crypto', () => {
  const actual =
    jest.requireActual<typeof import('node:crypto')>('node:crypto');
  return { ...actual, timingSafeEqual: jest.fn(actual.timingSafeEqual) };
});

describe('DeletionChallengeService', () => {
  const hmacKey = 'd'.repeat(32);
  const hmac = (secret: string) =>
    createHmac('sha256', hmacKey).update(secret).digest('hex');
  const challengeId = '3f1c2b9e-8d4a-4c6b-9e1f-2a7d5c8b0e41';
  const userId = '9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d';

  let service: DeletionChallengeService;
  let configGet: jest.Mock;
  let repository: {
    create: jest.Mock;
    save: jest.Mock;
    findOne: jest.Mock;
    update: jest.Mock;
  };

  const challengeWith = (
    fields: Partial<DeletionChallenge>,
  ): DeletionChallenge =>
    ({ id: challengeId, userId, ...fields }) as DeletionChallenge;

  beforeEach(async () => {
    repository = {
      create: jest.fn((input: unknown) => input),
      save: jest.fn((input: object) =>
        Promise.resolve({ id: challengeId, ...input }),
      ),
      findOne: jest.fn().mockResolvedValue(null),
      update: jest.fn().mockResolvedValue(undefined),
    };
    configGet = jest.fn(() => hmacKey);
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        DeletionChallengeService,
        {
          provide: getRepositoryToken(DeletionChallenge),
          useValue: repository,
        },
        { provide: ConfigService, useValue: { get: configGet } },
      ],
    }).compile();

    service = module.get(DeletionChallengeService);
  });

  it('uses the limits of the theory: 10-minute TTL, 5 attempts, 60 s pause', () => {
    expect(DELETION_CHALLENGE_TTL_SECONDS).toBe(600);
    expect(DELETION_CHALLENGE_MAX_ATTEMPTS).toBe(5);
    expect(DELETION_CHALLENGE_RESEND_AFTER_SECONDS).toBe(60);
  });

  describe('generateSecret', () => {
    it('creates a 6-digit OTP', () => {
      for (let i = 0; i < 50; i++) {
        expect(service.generateSecret(DeletionChallengeMethod.OTP)).toMatch(
          /^\d{6}$/,
        );
      }
    });

    it('creates a magic link secret of 32 bytes in base64url', () => {
      const secret = service.generateSecret(DeletionChallengeMethod.MAGIC_LINK);

      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(Buffer.from(secret, 'base64url')).toHaveLength(32);
    });
  });

  describe('hashSecret', () => {
    it('hashes with HMAC-SHA256 and DELETION_CHALLENGE_HMAC_KEY', () => {
      expect(service.hashSecret('123456')).toBe(hmac('123456'));
      expect(configGet).toHaveBeenCalledWith('DELETION_CHALLENGE_HMAC_KEY');
    });

    it('depends on the key, so another key gives another hash', () => {
      const withOurKey = service.hashSecret('123456');
      configGet.mockReturnValue('e'.repeat(32));

      expect(service.hashSecret('123456')).not.toBe(withOurKey);
    });
  });

  describe('lookups', () => {
    it('locks the unconsumed challenge of the user', async () => {
      await service.findActiveForUserForUpdate(userId);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { userId, consumedAt: IsNull() },
        lock: { mode: 'pessimistic_write' },
      });
    });

    it('locks a challenge by id and owner', async () => {
      await service.findByIdForUpdate(challengeId, userId);

      expect(repository.findOne).toHaveBeenCalledWith({
        where: { id: challengeId, userId },
        lock: { mode: 'pessimistic_write' },
      });
    });
  });

  describe('create', () => {
    it('stores only the HMAC of the secret, with attempts = 0', async () => {
      const { challenge, secret } = await service.create(
        userId,
        DeletionChallengeMethod.OTP,
      );

      const [[saved]] = repository.save.mock.calls as [
        [Record<string, unknown>],
      ];
      expect(saved).toMatchObject({
        userId,
        method: 'otp',
        secretHash: hmac(secret),
        attempts: 0,
      });
      expect(saved.lastSentAt).toBeInstanceOf(Date);
      expect(Object.values(saved)).not.toContain(secret);
      expect(challenge.id).toBe(challengeId);
    });

    it('stores only the HMAC of a magic link secret too', async () => {
      const { secret } = await service.create(
        userId,
        DeletionChallengeMethod.MAGIC_LINK,
      );

      const [[saved]] = repository.save.mock.calls as [
        [Record<string, unknown>],
      ];
      expect(saved.method).toBe('magic_link');
      expect(saved.secretHash).toMatch(/^[0-9a-f]{64}$/);
      expect(saved.secretHash).toBe(hmac(secret));
      expect(JSON.stringify(saved)).not.toContain(secret);
    });
  });

  describe('rotateSecret', () => {
    it('keeps the method, replaces the HMAC, moves last_sent_at, resets attempts', async () => {
      const old = challengeWith({
        method: DeletionChallengeMethod.MAGIC_LINK,
        secretHash: hmac('old'),
        lastSentAt: new Date(0),
        attempts: 3,
      });

      const { challenge, secret } = await service.rotateSecret(old);

      expect(secret).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(repository.update).toHaveBeenCalledWith(challengeId, {
        secretHash: hmac(secret),
        lastSentAt: expect.any(Date) as Date,
        attempts: 0,
      });
      expect(challenge).toMatchObject({
        method: 'magic_link',
        secretHash: hmac(secret),
        attempts: 0,
      });
      expect(challenge.lastSentAt.getTime()).toBeGreaterThan(0);
    });

    it('kills the old OTP: the new hash differs and the old code no longer matches', async () => {
      const old = challengeWith({
        method: DeletionChallengeMethod.OTP,
        // Not 6 digits, so the new OTP can never equal it by chance.
        secretHash: hmac('old-code'),
        lastSentAt: new Date(0),
        attempts: 4,
      });

      const { challenge, secret } = await service.rotateSecret(old);

      expect(secret).toMatch(/^\d{6}$/);
      expect(challenge.secretHash).not.toBe(old.secretHash);
      expect(service.secretMatches(challenge, secret)).toBe(true);
      expect(service.secretMatches(challenge, 'old-code')).toBe(false);
      // A rotated challenge is fresh again: TTL and pause restart.
      expect(service.isExpired(challenge)).toBe(false);
      expect(service.secondsUntilResend(challenge)).toBeGreaterThan(0);
    });
  });

  describe('consume', () => {
    it('sets consumed_at and the reason', async () => {
      await service.consume(
        challengeWith({}),
        DeletionChallengeConsumedReason.REPLACED,
      );

      expect(repository.update).toHaveBeenCalledWith(challengeId, {
        consumedAt: expect.any(Date) as Date,
        consumedReason: 'replaced',
      });
    });
  });

  describe('consumeAllForUser', () => {
    it('consumes the open challenges of the user with the reason', async () => {
      await service.consumeAllForUser(
        userId,
        DeletionChallengeConsumedReason.JOB_EXISTS,
      );

      expect(repository.update).toHaveBeenCalledWith(
        { userId, consumedAt: IsNull() },
        { consumedAt: expect.any(Date) as Date, consumedReason: 'job_exists' },
      );
    });
  });

  describe('buildMagicLinkToken', () => {
    it('joins the challenge id and the secret with a dot', () => {
      expect(service.buildMagicLinkToken(challengeId, 'secret')).toBe(
        `${challengeId}.secret`,
      );
    });
  });

  describe('secondsUntilResend', () => {
    const sentAt = new Date('2026-01-01T00:00:00.000Z');
    const at = (ms: number) => new Date(sentAt.getTime() + ms);

    it('counts down from 60 s, rounded up', () => {
      const challenge = challengeWith({ lastSentAt: sentAt });

      expect(service.secondsUntilResend(challenge, at(0))).toBe(60);
      expect(service.secondsUntilResend(challenge, at(18_500))).toBe(42);
      expect(service.secondsUntilResend(challenge, at(59_999))).toBe(1);
    });

    it('is 0 from exactly 60 s on', () => {
      const challenge = challengeWith({ lastSentAt: sentAt });

      expect(service.secondsUntilResend(challenge, at(60_000))).toBe(0);
      expect(service.secondsUntilResend(challenge, at(600_000))).toBe(0);
    });
  });

  describe('confirm helpers', () => {
    it('secretMatches: true only for the secret behind the stored HMAC', () => {
      const challenge = challengeWith({ secretHash: hmac('123456') });

      expect(service.secretMatches(challenge, '123456')).toBe(true);
      expect(service.secretMatches(challenge, '123457')).toBe(false);
    });

    it('secretMatches: compares the HMACs with timingSafeEqual', () => {
      const challenge = challengeWith({ secretHash: hmac('123456') });
      const compare = timingSafeEqual as unknown as jest.Mock;
      compare.mockClear();

      expect(service.secretMatches(challenge, '000000')).toBe(false);

      expect(compare).toHaveBeenCalledTimes(1);
      const [expected, actual] = compare.mock.calls[0] as [Buffer, Buffer];
      expect(expected.toString('hex')).toBe(hmac('123456'));
      expect(actual.toString('hex')).toBe(hmac('000000'));
    });

    it('secretMatches: false for a stored hash of another length', () => {
      const challenge = challengeWith({ secretHash: 'abcd' });
      expect(service.secretMatches(challenge, '123456')).toBe(false);
    });

    it('isExpired: 10 minutes from last_sent_at', () => {
      const lastSentAt = new Date('2026-01-01T12:00:00Z');
      const challenge = challengeWith({ lastSentAt });
      const at = (seconds: number) =>
        new Date(lastSentAt.getTime() + seconds * 1000);

      expect(service.isExpired(challenge, at(599))).toBe(false);
      expect(service.isExpired(challenge, at(599.999))).toBe(false);
      expect(service.isExpired(challenge, at(600))).toBe(true);
      expect(service.isExpired(challenge, at(3600))).toBe(true);
    });

    it('isExpired: a challenge sent just now is valid (default clock)', () => {
      expect(service.isExpired(challengeWith({ lastSentAt: new Date() }))).toBe(
        false,
      );
    });

    it('registerWrongOtp: four wrong codes keep it open, the fifth exhausts it', async () => {
      let challenge = challengeWith({
        attempts: 0,
        consumedAt: null,
        consumedReason: null,
      });

      for (let n = 1; n < DELETION_CHALLENGE_MAX_ATTEMPTS; n++) {
        challenge = await service.registerWrongOtp(challenge);
        expect(challenge).toMatchObject({
          attempts: n,
          consumedAt: null,
          consumedReason: null,
        });
      }

      challenge = await service.registerWrongOtp(challenge);
      expect(challenge.attempts).toBe(DELETION_CHALLENGE_MAX_ATTEMPTS);
      expect(challenge.consumedReason).toBe(
        DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
      );
      expect(repository.update).toHaveBeenCalledTimes(
        DELETION_CHALLENGE_MAX_ATTEMPTS,
      );
    });

    it('registerWrongOtp: counts, and the fifth consumes as attempts_exhausted', async () => {
      const fourth = await service.registerWrongOtp(
        challengeWith({ attempts: 3 }),
      );
      expect(fourth).toMatchObject({ attempts: 4, consumedAt: null });

      const fifth = await service.registerWrongOtp(
        challengeWith({ attempts: 4 }),
      );
      expect(fifth).toMatchObject({
        attempts: 5,
        consumedReason: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
      });
      expect(fifth.consumedAt).toBeInstanceOf(Date);
      expect(repository.update).toHaveBeenLastCalledWith(challengeId, {
        attempts: 5,
        consumedAt: fifth.consumedAt,
        consumedReason: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
      });
    });

    it('parseMagicLinkToken: challengeId.secret, else null', () => {
      const secret = 'A'.repeat(43);
      expect(service.parseMagicLinkToken(`${challengeId}.${secret}`)).toEqual({
        challengeId,
        secret,
      });
      expect(service.parseMagicLinkToken(`${challengeId}.short`)).toBeNull();
      expect(service.parseMagicLinkToken(`abc.${secret}`)).toBeNull();
      expect(
        service.parseMagicLinkToken(`${challengeId}.${secret}.x`),
      ).toBeNull();
    });
  });
});
