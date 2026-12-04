import { createHmac, randomBytes, randomInt } from 'node:crypto';

import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Repository } from 'typeorm';

import { ConfigService } from '@/core/config/config.service';
import { DeletionChallenge } from './deletion-challenge.entity';
import {
  CreatedDeletionChallenge,
  DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
  DeletionChallengeConsumedReason,
  DeletionChallengeMethod,
} from './deletion-challenge.types';

const OTP_MAX = 1_000_000;
const OTP_LENGTH = 6;
const MAGIC_LINK_SECRET_BYTES = 32;
const TOKEN_SEPARATOR = '.';

/**
 * Rows of `deletion_challenges` and their secrets: generation, HMAC, the
 * magic link token and the 60-second pause. The same shape as
 * `EmailChangeChallengeService`; confirm (task 10) adds the checks.
 *
 * No transactions and no SMTP here: `SelfDeletionService` opens the
 * transaction, decides the lock order and sends the email after the commit.
 * The `...ForUpdate` reads must run inside that transaction.
 */
@Injectable()
export class DeletionChallengeService {
  constructor(
    @InjectRepository(DeletionChallenge)
    private readonly challengesRepository: Repository<DeletionChallenge>,
    private readonly configService: ConfigService,
  ) {}

  /**
   * The user's unconsumed challenge (at most one, by the partial unique
   * index), locked until the transaction ends. Lock the user first.
   */
  findActiveForUserForUpdate(
    userId: string,
  ): Promise<DeletionChallenge | null> {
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
  ): Promise<DeletionChallenge | null> {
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
    method: DeletionChallengeMethod,
  ): Promise<CreatedDeletionChallenge> {
    const secret = this.generateSecret(method);

    const challenge = await this.challengesRepository.save(
      this.challengesRepository.create({
        userId,
        method,
        secretHash: this.hashSecret(secret),
        lastSentAt: new Date(),
        attempts: 0,
      }),
    );

    return { challenge, secret };
  }

  /**
   * Resend: a new secret of the same method, in the same row. Replacing
   * `secret_hash` kills the old code or link at once, `last_sent_at`
   * restarts the TTL and the pause, and the OTP counter goes back to 0.
   * The row is locked by the caller.
   */
  async rotateSecret(
    challenge: DeletionChallenge,
  ): Promise<CreatedDeletionChallenge> {
    const secret = this.generateSecret(challenge.method);
    const changes = {
      secretHash: this.hashSecret(secret),
      lastSentAt: new Date(),
      attempts: 0,
    };

    await this.challengesRepository.update(challenge.id, changes);
    return { challenge: { ...challenge, ...changes }, secret };
  }

  async consume(
    challenge: DeletionChallenge,
    reason: DeletionChallengeConsumedReason,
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
  generateSecret(method: DeletionChallengeMethod): string {
    if (method === DeletionChallengeMethod.OTP) {
      return randomInt(0, OTP_MAX).toString().padStart(OTP_LENGTH, '0');
    }
    return randomBytes(MAGIC_LINK_SECRET_BYTES).toString('base64url');
  }

  /**
   * The value stored in `secret_hash`: HMAC-SHA256 with its own key, so a
   * leaked table can't be brute-forced (only 10^6 OTP codes) and a deletion
   * code can't be reused as an email-change or login one.
   */
  hashSecret(secret: string): string {
    return createHmac(
      'sha256',
      this.configService.get('DELETION_CHALLENGE_HMAC_KEY'),
    )
      .update(secret)
      .digest('hex');
  }

  /**
   * The token that goes into the email link (in the URL fragment):
   * `challengeId.secret`, so confirm can find the challenge by its id.
   */
  buildMagicLinkToken(challengeId: string, secret: string): string {
    return `${challengeId}${TOKEN_SEPARATOR}${secret}`;
  }

  /**
   * Whole seconds until a new email is allowed (`last_sent_at + 60 s`);
   * 0 when it is allowed now. Rounded up, so a client that waits this long
   * is never too early.
   */
  secondsUntilResend(
    challenge: DeletionChallenge,
    now: Date = new Date(),
  ): number {
    const allowedAt =
      challenge.lastSentAt.getTime() +
      DELETION_CHALLENGE_RESEND_AFTER_SECONDS * 1000;
    return Math.max(0, Math.ceil((allowedAt - now.getTime()) / 1000));
  }
}
