import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { RegistrationChallenge } from './registration-challenge.entity';
import {
  CreatedRegistrationChallenge,
  REGISTRATION_CHALLENGE_MAX_ATTEMPTS,
  REGISTRATION_CHALLENGE_TTL_SECONDS,
  RegistrationChallengeConsumedReason,
  RegistrationChallengeMethod,
  RegistrationMagicLinkToken,
} from './registration-challenge.types';

const OTP_MAX = 1_000_000;
const OTP_LENGTH = 6;
const MAGIC_LINK_SECRET_BYTES = 32;
/**
 * 32 bytes in base64url without padding: ceil(32 * 4 / 3) = 43 characters.
 */
const MAGIC_LINK_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_SEPARATOR = '.';

@Injectable()
export class RegistrationChallengeService {
  constructor(
    @InjectRepository(RegistrationChallenge)
    private readonly challengesRepository: Repository<RegistrationChallenge>,
    private readonly configService: ConfigService,
  ) {}

  async create(
    userId: string,
    method: RegistrationChallengeMethod,
  ): Promise<CreatedRegistrationChallenge> {
    const secret = generateSecret(method);
    const now = new Date();

    const challenge = await this.challengesRepository.save(
      this.challengesRepository.create({
        userId,
        method,
        secretHash: this.hmac(secret),
        expiresAt: new Date(
          now.getTime() + REGISTRATION_CHALLENGE_TTL_SECONDS * 1000,
        ),
        lastSentAt: now,
      }),
    );

    return { challenge, secret };
  }

  /**
   * Found by id only, for both methods. The secret is compared later, against
   * this one attempt: a 6-digit HMAC must never be searched across the whole
   * table. The method filter makes a code sent for a magic link attempt (or a
   * link token for an OTP one) look like an attempt that does not exist.
   *
   * Without a lock: the row may change right after this read, so a caller that
   * writes must read it again with `findAttemptForUpdate`.
   */
  findAttempt(
    attemptId: string,
    method: RegistrationChallengeMethod,
  ): Promise<RegistrationChallenge | null> {
    return this.challengesRepository.findOne({
      where: { id: attemptId, method },
    });
  }

  /**
   * The same lookup with the row locked (`SELECT ... FOR UPDATE`) until the
   * transaction ends: a parallel confirmation of the same attempt waits here
   * and then sees the committed counter and `consumedAt`. Must be called
   * inside a transaction. If the user is locked too, lock the user first.
   */
  findAttemptForUpdate(
    attemptId: string,
    method: RegistrationChallengeMethod,
  ): Promise<RegistrationChallenge | null> {
    return this.challengesRepository.findOne({
      where: { id: attemptId, method },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * The newest attempt of the user, whatever its state: the resend cooldown is
   * counted from it. Locked like `findAttemptForUpdate`. Must be called inside
   * a transaction, with the user locked first: then no parallel resend can add
   * a newer attempt.
   */
  findLatestForUserForUpdate(
    userId: string,
  ): Promise<RegistrationChallenge | null> {
    return this.challengesRepository.findOne({
      where: { userId },
      order: { lastSentAt: 'DESC' },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * Constant-time comparison of the HMACs: `===` stops at the first different
   * character, and the response time would leak how much of the hash matched.
   */
  secretMatches(challenge: RegistrationChallenge, secret: string): boolean {
    const expected = Buffer.from(challenge.secretHash, 'hex');
    const actual = Buffer.from(this.hmac(secret), 'hex');

    // timingSafeEqual throws on different lengths; a stored hash is always 32 bytes.
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  /**
   * The token that goes into the email link (in the URL fragment).
   */
  buildMagicLinkToken(attemptId: string, secret: string): string {
    return `${attemptId}${TOKEN_SEPARATOR}${secret}`;
  }

  /**
   * Splits `attemptId.secret`. Returns null for any other shape, so the caller
   * answers 400 without touching the database (Postgres would fail on an id
   * that is not a UUID). Neither part can contain a dot (UUID and base64url),
   * so the token has exactly one.
   */
  parseMagicLinkToken(token: string): RegistrationMagicLinkToken | null {
    const parts = token.split(TOKEN_SEPARATOR);
    if (parts.length !== 2) {
      return null;
    }

    const [attemptId, secret] = parts;
    if (!isUUID(attemptId) || !MAGIC_LINK_SECRET_PATTERN.test(secret)) {
      return null;
    }
    return { attemptId, secret };
  }

  /**
   * Counts a wrong OTP. The fifth one also consumes the attempt, so the next
   * request is rejected even with the correct code. The row is locked by the
   * caller, so reading `attempts` and writing `attempts + 1` cannot race.
   */
  async registerWrongSecret(
    challenge: RegistrationChallenge,
  ): Promise<RegistrationChallenge> {
    const attempts = challenge.attempts + 1;
    const exhausted = attempts >= REGISTRATION_CHALLENGE_MAX_ATTEMPTS;
    const changes = {
      attempts,
      consumedAt: exhausted ? new Date() : null,
      consumedReason: exhausted
        ? RegistrationChallengeConsumedReason.ATTEMPTS_EXHAUSTED
        : null,
    };

    await this.challengesRepository.update(challenge.id, changes);
    return { ...challenge, ...changes };
  }

  async consume(
    challenge: RegistrationChallenge,
    reason: RegistrationChallengeConsumedReason,
  ): Promise<void> {
    await this.challengesRepository.update(challenge.id, {
      consumedAt: new Date(),
      consumedReason: reason,
    });
  }

  private hmac(secret: string): string {
    return createHmac(
      'sha256',
      this.configService.get('REGISTRATION_CHALLENGE_HMAC_KEY'),
    )
      .update(secret)
      .digest('hex');
  }
}

function generateSecret(method: RegistrationChallengeMethod): string {
  if (method === RegistrationChallengeMethod.OTP) {
    return randomInt(0, OTP_MAX).toString().padStart(OTP_LENGTH, '0');
  }
  return randomBytes(MAGIC_LINK_SECRET_BYTES).toString('base64url');
}
