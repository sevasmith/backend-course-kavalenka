import {
  createHmac,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { IsNull, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import {
  CreatedEmailChangeChallenge,
  EMAIL_CHANGE_CHALLENGE_TTL_SECONDS,
  EMAIL_CHANGE_MAX_ATTEMPTS,
  EMAIL_CHANGE_RESEND_AFTER_SECONDS,
  EmailChangeMagicLinkToken,
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';

const OTP_MAX = 1_000_000;
const OTP_LENGTH = 6;
const MAGIC_LINK_SECRET_BYTES = 32;
/**
 * 32 bytes in base64url without padding: ceil(32 * 4 / 3) = 43 characters.
 */
const MAGIC_LINK_SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const TOKEN_SEPARATOR = '.';

/**
 * Rows of `email_change_challenges` and their secrets: generation, HMAC,
 * the constant-time check, the magic link token, the TTL, the OTP counter
 * and the 60-second pause.
 *
 * No transactions and no SMTP here: `EmailChangeService` opens the
 * transaction, decides the lock order and sends the email after the commit.
 * The `...ForUpdate` reads must run inside that transaction.
 */
@Injectable()
export class EmailChangeChallengeService {
  constructor(
    @InjectRepository(EmailChangeChallenge)
    private readonly challengesRepository: Repository<EmailChangeChallenge>,
    private readonly configService: ConfigService,
  ) {}

  /**
   * The user's unconsumed challenge (at most one, by the partial unique
   * index), locked until the transaction ends. Lock the user first.
   */
  findActiveForUserForUpdate(
    userId: string,
  ): Promise<EmailChangeChallenge | null> {
    return this.challengesRepository.findOne({
      where: { userId, consumedAt: IsNull() },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * By `challengeId` and owner, whatever its state, locked. Filtering by
   * `userId` makes another user's challenge look exactly like a missing one.
   * Lock the user first.
   */
  findByIdForUpdate(
    challengeId: string,
    userId: string,
  ): Promise<EmailChangeChallenge | null> {
    return this.challengesRepository.findOne({
      where: { id: challengeId, userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * Inserts a new challenge with a fresh secret and `attempts = 0`. Only the
   * HMAC is stored; the plain secret is returned once, for the email.
   * Consume the previous challenge first: the partial unique index allows
   * one unconsumed challenge per user.
   */
  async create(
    userId: string,
    newEmail: string,
    method: EmailChangeChallengeMethod,
  ): Promise<CreatedEmailChangeChallenge> {
    const secret = this.generateSecret(method);

    const challenge = await this.challengesRepository.save(
      this.challengesRepository.create({
        userId,
        newEmail,
        method,
        secretHash: this.hashSecret(secret),
        lastSentAt: new Date(),
        attempts: 0,
      }),
    );

    return { challenge, secret };
  }

  /**
   * Resend: a new secret of the same method, in the same row, for the same
   * `new_email`. Replacing `secret_hash` kills the old code or link at once,
   * `last_sent_at` restarts the TTL and the pause, and the OTP counter goes
   * back to 0. The row is locked by the caller.
   */
  async rotateSecret(
    challenge: EmailChangeChallenge,
  ): Promise<CreatedEmailChangeChallenge> {
    const secret = this.generateSecret(challenge.method);
    const changes = {
      secretHash: this.hashSecret(secret),
      lastSentAt: new Date(),
      attempts: 0,
    };

    await this.challengesRepository.update(challenge.id, changes);
    return { challenge: { ...challenge, ...changes }, secret };
  }

  /**
   * Counts a wrong OTP. The fifth one also consumes the challenge as
   * `attempts_exhausted` in the same `UPDATE`, so the counter and the reason
   * can't get out of step. The row is locked by the caller, so reading
   * `attempts` and writing `attempts + 1` cannot race.
   */
  async registerWrongOtp(
    challenge: EmailChangeChallenge,
  ): Promise<EmailChangeChallenge> {
    const attempts = challenge.attempts + 1;
    const exhausted = attempts >= EMAIL_CHANGE_MAX_ATTEMPTS;
    const changes = {
      attempts,
      consumedAt: exhausted ? new Date() : null,
      consumedReason: exhausted
        ? EmailChangeChallengeConsumedReason.ATTEMPTS_EXHAUSTED
        : null,
    };

    await this.challengesRepository.update(challenge.id, changes);
    return { ...challenge, ...changes };
  }

  async consume(
    challenge: EmailChangeChallenge,
    reason: EmailChangeChallengeConsumedReason,
  ): Promise<void> {
    await this.challengesRepository.update(challenge.id, {
      consumedAt: new Date(),
      consumedReason: reason,
    });
  }

  /**
   * OTP: 6 digits with leading zeros, from a CSPRNG (`randomInt`, not
   * `Math.random`). Magic link: 32 random bytes as base64url, safe in a URL.
   */
  generateSecret(method: EmailChangeChallengeMethod): string {
    if (method === EmailChangeChallengeMethod.OTP) {
      return randomInt(0, OTP_MAX).toString().padStart(OTP_LENGTH, '0');
    }
    return randomBytes(MAGIC_LINK_SECRET_BYTES).toString('base64url');
  }

  /**
   * The value stored in `secret_hash`. HMAC with its own server key, not a
   * plain SHA-256: there are only 10^6 OTP codes, so without the key a
   * leaked table could be brute-forced in seconds.
   */
  hashSecret(secret: string): string {
    return createHmac('sha256', this.configService.get('EMAIL_CHANGE_HMAC_KEY'))
      .update(secret)
      .digest('hex');
  }

  /**
   * Constant-time comparison of the HMACs: `===` stops at the first
   * different character, and the response time would leak how much matched.
   */
  secretMatches(challenge: EmailChangeChallenge, secret: string): boolean {
    const expected = Buffer.from(challenge.secretHash, 'hex');
    const actual = Buffer.from(this.hashSecret(secret), 'hex');

    // timingSafeEqual throws on different lengths; a stored hash is always 32 bytes.
    return (
      expected.length === actual.length && timingSafeEqual(expected, actual)
    );
  }

  /**
   * The token that goes into the email link (in the URL fragment):
   * `challengeId.secret`, so confirm can find the challenge by its id.
   */
  buildMagicLinkToken(challengeId: string, secret: string): string {
    return `${challengeId}${TOKEN_SEPARATOR}${secret}`;
  }

  /**
   * Splits `challengeId.secret`. Returns null for any other shape, so the
   * caller answers 400 without touching the database. Neither part can
   * contain a dot (UUID and base64url), so the token has exactly one.
   */
  parseMagicLinkToken(token: string): EmailChangeMagicLinkToken | null {
    const parts = token.split(TOKEN_SEPARATOR);
    if (parts.length !== 2) {
      return null;
    }

    const [challengeId, secret] = parts;
    if (!isUUID(challengeId) || !MAGIC_LINK_SECRET_PATTERN.test(secret)) {
      return null;
    }
    return { challengeId, secret };
  }

  /**
   * Expired at exactly `last_sent_at + 10 min` and later. Computed, not
   * stored: the table has no `expires_at` (BCNF), and a resend moves
   * `last_sent_at`, so it restarts the TTL.
   */
  isExpired(challenge: EmailChangeChallenge, now: Date = new Date()): boolean {
    const expiresAt =
      challenge.lastSentAt.getTime() +
      EMAIL_CHANGE_CHALLENGE_TTL_SECONDS * 1000;
    return now.getTime() >= expiresAt;
  }

  /**
   * Whole seconds until a new email is allowed (`last_sent_at + 60 s`);
   * 0 when it is allowed now. Rounded up, so a client that waits this long
   * is never too early.
   */
  secondsUntilResend(
    challenge: EmailChangeChallenge,
    now: Date = new Date(),
  ): number {
    const allowedAt =
      challenge.lastSentAt.getTime() + EMAIL_CHANGE_RESEND_AFTER_SECONDS * 1000;
    return Math.max(0, Math.ceil((allowedAt - now.getTime()) / 1000));
  }
}
