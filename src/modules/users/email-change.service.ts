import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { MailService } from '@/core/mail/mail.service';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import {
  CreatedEmailChangeChallenge,
  EMAIL_CHANGE_ATTEMPTS_EXHAUSTED_MESSAGE,
  EMAIL_CHANGE_CHALLENGE_CANCELLED_MESSAGE,
  EMAIL_CHANGE_CHALLENGE_TTL_SECONDS,
  EMAIL_CHANGE_RESEND_AFTER_SECONDS,
  EMAIL_CHANGE_TOO_SOON_MESSAGE,
  EmailChangeAccepted,
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
  EMAIL_UNAVAILABLE_MESSAGE,
  INVALID_EMAIL_CHANGE_CHALLENGE_MESSAGE,
} from './email-change-challenge.types';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/**
 * Self email change (1.5 §1.3.2): start a challenge and resend it.
 *
 * Every write runs in one transaction that locks the user, then the
 * challenge: the same order as PATCH, confirm and deletion, so two of them
 * never wait for each other in a cycle (a deadlock). The email goes out only
 * after the commit, and only to the new address.
 *
 * The route checks the session, `users@update` and Self before calling this.
 */
@Injectable()
export class EmailChangeService {
  private readonly logger = new Logger(EmailChangeService.name);

  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly challengeService: EmailChangeChallengeService,
    private readonly mailService: MailService,
  ) {}

  /**
   * `newEmail` must already be normalized. Replaces the user's open
   * challenge (as `replaced`) after the 60-second pause.
   */
  async start(userId: string, newEmail: string): Promise<EmailChangeAccepted> {
    const created = await this.commitOr503(
      () => this.replaceChallenge(userId, newEmail),
      userId,
    );
    this.logger.log(
      `Email change challenge created, method=${created.challenge.method}, ` +
        `challengeId=${created.challenge.id}, userId=${userId}`,
    );
    return this.sendAndAccept(created);
  }

  /**
   * Same method and address, new secret. The old code or link stops working
   * as soon as the transaction commits, even if the email then fails.
   */
  async resend(
    userId: string,
    challengeId: string,
  ): Promise<EmailChangeAccepted> {
    const rotated = await this.commitOr503(
      () => this.rotateChallenge(userId, challengeId),
      userId,
    );
    this.logger.log(
      `Email change challenge resent, method=${rotated.challenge.method}, ` +
        `challengeId=${challengeId}, userId=${userId}`,
    );
    return this.sendAndAccept(rotated);
  }

  /**
   * One transaction:
   * 1. Lock the user; recheck `active` (a block may have landed after the
   *    access check).
   * 2. The new address is the current one or taken by any `users` row → 409.
   * 3. Lock the open challenge; inside the 60-second pause → 429.
   * 4. Consume it as `replaced`, then insert the new one: the partial unique
   *    index allows only one unconsumed challenge per user.
   * Rejections come before any write, so throwing rolls back nothing.
   */
  @Transactional()
  private async replaceChallenge(
    userId: string,
    newEmail: string,
  ): Promise<CreatedEmailChangeChallenge> {
    const user = await this.lockActiveUser(userId);
    await this.rejectUnavailableEmail(user, newEmail);

    const previous =
      await this.challengeService.findActiveForUserForUpdate(userId);
    if (previous) {
      this.rejectIfTooSoon(previous);
      await this.challengeService.consume(
        previous,
        EmailChangeChallengeConsumedReason.REPLACED,
      );
      this.logger.log(
        `Email change challenge replaced, oldChallengeId=${previous.id}, userId=${userId}`,
      );
    }

    // The server picks the method; the client never chooses it.
    const method = this.configService.get('EMAIL_CHANGE_METHOD');
    return this.challengeService.create(userId, newEmail, method);
  }

  /**
   * One transaction: lock the user, then the challenge by id and owner;
   * reject a consumed one by its reason (1.5 §1.3.2) and one inside the
   * pause; then a new secret in the same row. An expired TTL is fine:
   * resend is how an expired challenge gets a new secret.
   */
  @Transactional()
  private async rotateChallenge(
    userId: string,
    challengeId: string,
  ): Promise<CreatedEmailChangeChallenge> {
    await this.lockActiveUser(userId);

    const challenge = await this.challengeService.findByIdForUpdate(
      challengeId,
      userId,
    );
    if (!challenge) {
      this.logger.warn(
        `Email change resend rejected, reason=not_found, challengeId=${challengeId}, userId=${userId}`,
      );
      throw new BadRequestException(
        apiError(ErrorCode.BAD_REQUEST, INVALID_EMAIL_CHANGE_CHALLENGE_MESSAGE),
      );
    }
    if (challenge.consumedAt !== null) {
      this.rejectConsumed(challenge);
    }

    this.rejectIfTooSoon(challenge);
    return this.challengeService.rotateSecret(challenge);
  }

  /**
   * The access check already saw `active`, but the status may have changed
   * since; under the lock it cannot change until the commit. A blocked user
   * has no open challenge left (blocking consumes it as `user_inactive`).
   */
  private async lockActiveUser(userId: string): Promise<User> {
    const user = await this.usersService.findByIdForUpdate(userId);
    if (user?.status !== UserStatus.ACTIVE) {
      this.logger.warn(
        `Email change rejected, reason=user_inactive, userId=${userId}`,
      );
      throw new UnauthorizedException(
        apiError(ErrorCode.INVALID_SESSION, 'Session is no longer valid'),
      );
    }
    return user;
  }

  /**
   * 409 when the address is the user's own or belongs to any other row
   * (`pending`, `blocked` and `deleting` users too: the unique index covers
   * all of them). The same message for both, so the answer does not say
   * whether someone else has the address.
   *
   * Only a friendlier early answer, not a reservation: another user can take
   * the address after this check. The unique index on `users.email` decides
   * at confirm time.
   */
  private async rejectUnavailableEmail(
    user: User,
    newEmail: string,
  ): Promise<void> {
    const isCurrent = user.email === newEmail;
    if (!isCurrent && !(await this.usersService.findByEmail(newEmail))) {
      return;
    }

    this.logger.warn(
      `Email change rejected, reason=${isCurrent ? 'same_email' : 'email_taken'}, userId=${user.id}`,
    );
    throw new ConflictException(
      apiError(ErrorCode.CONFLICT, EMAIL_UNAVAILABLE_MESSAGE),
    );
  }

  /**
   * 1.5 §1.3.2: `attempts_exhausted` → 429; `admin_override` and
   * `email_conflict` → 409 (someone else decided); anything else
   * (`replaced`, `confirmed`, `user_inactive`) → 400, like a missing one.
   */
  private rejectConsumed(challenge: EmailChangeChallenge): never {
    const reason = challenge.consumedReason;
    this.logger.warn(
      `Email change resend rejected, reason=${reason}, method=${challenge.method}, ` +
        `challengeId=${challenge.id}, userId=${challenge.userId}`,
    );

    switch (reason) {
      case EmailChangeChallengeConsumedReason.ATTEMPTS_EXHAUSTED:
        throw new HttpException(
          apiError(
            ErrorCode.RATE_LIMIT_EXCEEDED,
            EMAIL_CHANGE_ATTEMPTS_EXHAUSTED_MESSAGE,
          ),
          HttpStatus.TOO_MANY_REQUESTS,
        );
      case EmailChangeChallengeConsumedReason.ADMIN_OVERRIDE:
      case EmailChangeChallengeConsumedReason.EMAIL_CONFLICT:
        throw new ConflictException(
          apiError(
            ErrorCode.CONFLICT,
            EMAIL_CHANGE_CHALLENGE_CANCELLED_MESSAGE,
          ),
        );
      default:
        throw new BadRequestException(
          apiError(
            ErrorCode.BAD_REQUEST,
            INVALID_EMAIL_CHANGE_CHALLENGE_MESSAGE,
          ),
        );
    }
  }

  /** 429 with `retryAfterSeconds` while `last_sent_at + 60 s` is ahead. */
  private rejectIfTooSoon(challenge: EmailChangeChallenge): void {
    const retryAfterSeconds =
      this.challengeService.secondsUntilResend(challenge);
    if (retryAfterSeconds === 0) {
      return;
    }

    this.logger.warn(
      `Email change rejected, reason=too_soon, method=${challenge.method}, ` +
        `challengeId=${challenge.id}, userId=${challenge.userId}, ` +
        `retryAfterSeconds=${retryAfterSeconds}`,
    );
    throw new HttpException(
      apiError(ErrorCode.RATE_LIMIT_EXCEEDED, EMAIL_CHANGE_TOO_SOON_MESSAGE, {
        retryAfterSeconds,
      }),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /**
   * Runs the transaction. An `HttpException` is a decided answer (401, 400,
   * 409, 429) and passes through; anything else means nothing was committed
   * (e.g. the database is down), so no email is sent and the client gets 503.
   */
  private async commitOr503<T>(
    transaction: () => Promise<T>,
    userId: string,
  ): Promise<T> {
    try {
      return await transaction();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      this.logger.error(
        `Email change not committed, userId=${userId}: ${(error as Error).name}`,
      );
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Email change is temporarily unavailable',
        ),
      );
    }
  }

  /**
   * After the commit: send the secret to `new_email` only (never to the
   * current address). If SMTP fails, the challenge stays valid and the 503
   * carries its safe fields, so the client can resend after the pause.
   */
  private async sendAndAccept({
    challenge,
    secret,
  }: CreatedEmailChangeChallenge): Promise<EmailChangeAccepted> {
    const accepted: EmailChangeAccepted = {
      confirmationRequired: true,
      method: challenge.method,
      challengeId: challenge.id,
      expiresInSeconds: EMAIL_CHANGE_CHALLENGE_TTL_SECONDS,
      resendAfterSeconds: EMAIL_CHANGE_RESEND_AFTER_SECONDS,
    };

    try {
      if (challenge.method === EmailChangeChallengeMethod.OTP) {
        await this.mailService.sendEmailChangeOtp(challenge.newEmail, secret);
      } else {
        await this.mailService.sendEmailChangeMagicLink(
          challenge.newEmail,
          this.buildMagicLink(challenge.id, secret),
        );
      }
    } catch (error) {
      // The code only: an SMTP error message can quote the recipient address.
      const { code, name } = error as Error & { code?: string };
      this.logger.error(
        `Email change email failed, method=${challenge.method}, ` +
          `challengeId=${challenge.id}, userId=${challenge.userId}: ${code ?? name}`,
      );
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Confirmation email could not be sent',
          {
            confirmationRequired: true,
            method: challenge.method,
            challengeId: challenge.id,
            retryAfterSeconds: EMAIL_CHANGE_RESEND_AFTER_SECONDS,
          },
        ),
      );
    }

    this.logger.log(
      `Email change email sent, method=${challenge.method}, ` +
        `challengeId=${challenge.id}, userId=${challenge.userId}`,
    );
    return accepted;
  }

  /**
   * The token goes into the fragment (#): browsers never send it to the
   * server or in `Referer`, so opening the link changes nothing by itself.
   * The page reads it and POSTs it to confirm with the session cookie.
   */
  private buildMagicLink(challengeId: string, secret: string): string {
    const url = new URL(this.configService.get('EMAIL_CHANGE_CONFIRM_URL')!);
    url.hash = this.challengeService.buildMagicLinkToken(challengeId, secret);
    return url.toString();
  }
}
