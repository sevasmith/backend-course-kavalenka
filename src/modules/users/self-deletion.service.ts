import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { MailService } from '@/core/mail/mail.service';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import {
  CreatedDeletionChallenge,
  DELETION_ATTEMPTS_EXHAUSTED_MESSAGE,
  DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
  DELETION_CHALLENGE_TOO_SOON_MESSAGE,
  DELETION_CHALLENGE_TTL_SECONDS,
  DELETION_JOB_EXISTS_MESSAGE,
  DeletionChallengeAccepted,
  DeletionChallengeConsumedReason,
  DeletionChallengeMethod,
  INVALID_DELETION_CHALLENGE_MESSAGE,
} from './deletion-challenge.types';
import { DeletionJob } from './deletion-job.entity';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/**
 * Self account deletion (1.6 §1.3.1): start a deletion challenge and resend
 * it. Confirm comes in a later step.
 *
 * Every write runs in one transaction that locks the user, then the
 * challenge, then the deletion job: the common order of all user /
 * challenge / job transactions, so two of them never deadlock. The email
 * goes out only after the commit, to the user's current address.
 *
 * The route checks the session, `users@delete` and Self before calling this.
 */
@Injectable()
export class SelfDeletionService {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly challengeService: DeletionChallengeService,
    private readonly mailService: MailService,
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
  ) {}

  /**
   * `POST /users/{userId}/deletion-challenge`. Replaces the user's open
   * challenge (as `replaced`) after the 60-second pause.
   */
  async initiate(userId: string): Promise<DeletionChallengeAccepted> {
    const created = await this.commitOr503(() => this.replaceChallenge(userId));
    return this.sendAndAccept(created);
  }

  /**
   * `POST /users/{userId}/deletion-challenge/resend`. Same method, new
   * secret. The old code or link stops working as soon as the transaction
   * commits, even if the email then fails.
   */
  async resend(
    userId: string,
    challengeId: string,
  ): Promise<DeletionChallengeAccepted> {
    const rotated = await this.commitOr503(() =>
      this.rotateChallenge(userId, challengeId),
    );
    return this.sendAndAccept(rotated);
  }

  /**
   * One transaction (1.6 §1.3.1, initiation):
   * 1. Lock the user, then the open challenge, then the deletion job.
   * 2. A job exists → 409, no email.
   * 3. User no longer `active` → 401.
   * 4. Open challenge inside the 60-second pause → 429.
   * 5. Consume it as `replaced`, then insert the new one: the partial unique
   *    index allows only one unconsumed challenge per user.
   * Rejections come before any write, so throwing rolls back nothing.
   */
  @Transactional()
  private async replaceChallenge(userId: string): Promise<ChallengeToSend> {
    const user = await this.usersService.findByIdForUpdate(userId);
    const previous =
      await this.challengeService.findActiveForUserForUpdate(userId);
    const job = await this.findJobForUpdate(userId);

    if (job) {
      throw jobExistsError();
    }
    this.assertActive(user);
    if (previous) {
      this.rejectIfTooSoon(previous);
      await this.challengeService.consume(
        previous,
        DeletionChallengeConsumedReason.REPLACED,
      );
    }

    // The server picks the method; the client never chooses it.
    const method = this.configService.get('DELETION_CONFIRMATION_METHOD');
    const created = await this.challengeService.create(userId, method);
    return { ...created, email: user.email };
  }

  /**
   * One transaction (1.6 §1.3.1, resend): lock the user, then the challenge
   * by id and owner; reject a consumed one by its reason and one inside the
   * pause; then a new secret in the same row. An expired TTL is fine:
   * resend is how an expired challenge gets a new secret.
   */
  @Transactional()
  private async rotateChallenge(
    userId: string,
    challengeId: string,
  ): Promise<ChallengeToSend> {
    const user = await this.usersService.findByIdForUpdate(userId);
    this.assertActive(user);

    const challenge = await this.challengeService.findByIdForUpdate(
      challengeId,
      userId,
    );
    if (!challenge) {
      throw invalidChallengeError();
    }
    if (challenge.consumedAt !== null) {
      throw consumedChallengeError(challenge.consumedReason);
    }

    this.rejectIfTooSoon(challenge);
    const rotated = await this.challengeService.rotateSecret(challenge);
    return { ...rotated, email: user.email };
  }

  /**
   * The user's deletion job, locked (third in the lock order). `user_id` is
   * unique, so there is at most one.
   */
  private findJobForUpdate(userId: string): Promise<DeletionJob | null> {
    return this.jobsRepository.findOne({
      where: { userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * The access check already saw `active`, but the status may have changed
   * since; under the lock it cannot change until the commit.
   */
  private assertActive(user: User | null): asserts user is User {
    if (user?.status !== UserStatus.ACTIVE) {
      throw sessionNoLongerValidError();
    }
  }

  /** 429 with `retryAfterSeconds` while `last_sent_at + 60 s` is ahead. */
  private rejectIfTooSoon(challenge: DeletionChallenge): void {
    const retryAfterSeconds =
      this.challengeService.secondsUntilResend(challenge);
    if (retryAfterSeconds === 0) {
      return;
    }

    throw new HttpException(
      apiError(
        ErrorCode.RATE_LIMIT_EXCEEDED,
        DELETION_CHALLENGE_TOO_SOON_MESSAGE,
        { retryAfterSeconds },
      ),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Runs the transaction. An `HttpException` is a decided answer (400, 401,
   * 409, 429) and passes through; anything else means nothing was committed
   * (e.g. the database is down), so no email is sent and the client gets 503.
   */
  private async commitOr503<T>(transaction: () => Promise<T>): Promise<T> {
    try {
      return await transaction();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Account deletion is temporarily unavailable',
        ),
      );
    }
  }

  /**
   * After the commit: send the secret to the user's current (normalized)
   * email. If SMTP fails, the challenge stays valid and the 503 carries its
   * safe fields, so the client can resend after the pause.
   */
  private async sendAndAccept({
    challenge,
    secret,
    email,
  }: ChallengeToSend): Promise<DeletionChallengeAccepted> {
    try {
      if (challenge.method === DeletionChallengeMethod.OTP) {
        await this.mailService.sendDeletionOtp(email, secret);
      } else {
        await this.mailService.sendDeletionMagicLink(
          email,
          this.buildMagicLink(challenge.id, secret),
        );
      }
    } catch {
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Confirmation email could not be sent',
          {
            confirmationRequired: true,
            method: challenge.method,
            challengeId: challenge.id,
            retryAfterSeconds: DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
          },
        ),
      );
    }

    return {
      confirmationRequired: true,
      method: challenge.method,
      challengeId: challenge.id,
      expiresInSeconds: DELETION_CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: DELETION_CHALLENGE_RESEND_AFTER_SECONDS,
    };
  }

  /**
   * The token goes into the fragment (#): browsers never send it to the
   * server or in `Referer`, so opening the link changes nothing by itself.
   * The page reads it and POSTs it to confirm with the session cookie.
   */
  private buildMagicLink(challengeId: string, secret: string): string {
    const url = new URL(this.configService.get('DELETION_CONFIRM_URL')!);
    url.hash = this.challengeService.buildMagicLinkToken(challengeId, secret);
    return url.toString();
  }
}

/**
 * The answer for a challenge that is already consumed (1.6 §1.3.1, the same
 * for confirm in §1.3.2):
 * - `attempts_exhausted` → 429: request a new challenge;
 * - `job_exists` → 409: the deletion was already accepted;
 * - `replaced`, `confirmed`, `user_inactive` → 400, like a missing one.
 */
export function consumedChallengeError(
  reason: DeletionChallengeConsumedReason | null,
): HttpException {
  switch (reason) {
    case DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED:
      return new HttpException(
        apiError(
          ErrorCode.RATE_LIMIT_EXCEEDED,
          DELETION_ATTEMPTS_EXHAUSTED_MESSAGE,
        ),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    case DeletionChallengeConsumedReason.JOB_EXISTS:
      return jobExistsError();
    default:
      return invalidChallengeError();
  }
}

function jobExistsError(): ConflictException {
  return new ConflictException(
    apiError(ErrorCode.CONFLICT, DELETION_JOB_EXISTS_MESSAGE),
  );
}

function invalidChallengeError(): BadRequestException {
  return new BadRequestException(
    apiError(ErrorCode.BAD_REQUEST, INVALID_DELETION_CHALLENGE_MESSAGE),
  );
}

/** 401 `invalid_session`: the user stopped being `active` mid-flow. */
function sessionNoLongerValidError(): UnauthorizedException {
  return new UnauthorizedException(
    apiError(ErrorCode.INVALID_SESSION, 'Session is no longer valid'),
  );
}

/**
 * What the transaction hands to the send step: the challenge, its plain
 * secret and the user's current email, read under the user lock.
 */
interface ChallengeToSend extends CreatedDeletionChallenge {
  email: string;
}
