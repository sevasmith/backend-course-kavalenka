import {
  BadRequestException,
  ConflictException,
  HttpException,
  HttpStatus,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { MailService } from '@/core/mail/mail.service';
import {
  EmailChangeAuditEventName,
  EmailChangeAuditLogger,
} from './email-change-audit';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import { EmailChangeSendLimiter } from './email-change-send-limiter';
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
import type { ConfirmEmailChangeDto } from './dto/email-change.dto';
import type { UserProfileSource } from './dto/user-profile.dto';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/**
 * Self email change (1.5 §1.3.2, §1.3.3): start a challenge, resend it,
 * confirm it.
 *
 * Every write runs in one transaction that locks the user, then the
 * challenge: the same order as PATCH, confirm and deletion, so two of them
 * never wait for each other in a cycle (a deadlock). The email goes out only
 * after the commit, and only to the new address. The email address itself
 * changes only at confirm, which also needs this user's valid session.
 *
 * The route checks the session, `users@update` and Self before calling this.
 */
@Injectable()
export class EmailChangeService {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly challengeService: EmailChangeChallengeService,
    private readonly mailService: MailService,
    private readonly sendLimiter: EmailChangeSendLimiter,
    private readonly audit: EmailChangeAuditLogger,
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
    this.audit.record({
      event: 'created',
      userId,
      challengeId: created.challenge.id,
      method: created.challenge.method,
    });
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
    this.audit.record({
      event: 'resent',
      userId,
      challengeId,
      method: rotated.challenge.method,
    });
    return this.sendAndAccept(rotated);
  }

  /**
   * One transaction:
   * 1. Lock the user; recheck `active` (a block may have landed after the
   *    access check).
   * 2. The new address is the current one or taken by any `users` row → 409.
   * 3. Lock the open challenge; inside the 60-second pause → 429.
   * 4. More than 5 emails this hour → 429.
   * 5. Consume it as `replaced`, then insert the new one: the partial unique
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
    }
    await this.sendLimiter.consume(userId);

    if (previous) {
      await this.challengeService.consume(
        previous,
        EmailChangeChallengeConsumedReason.REPLACED,
      );
      this.audit.record({
        event: 'replaced',
        userId,
        challengeId: previous.id,
        method: previous.method,
      });
    }

    // The server picks the method; the client never chooses it.
    const method = this.configService.get('EMAIL_CHANGE_METHOD');
    return this.challengeService.create(userId, newEmail, method);
  }

  /**
   * One transaction: lock the user, then the challenge by id and owner;
   * reject a consumed one by its reason (1.5 §1.3.2), one inside the
   * pause, and more than 5 emails this hour; then a new secret in the same
   * row. An expired TTL is fine:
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
      this.audit.record({
        event: 'rejected',
        userId,
        challengeId,
        reason: 'not_found',
      });
      throw invalidChallengeError();
    }
    if (challenge.consumedAt !== null) {
      this.rejectConsumed(challenge);
    }

    this.rejectIfTooSoon(challenge);
    await this.sendLimiter.consume(userId);
    return this.challengeService.rotateSecret(challenge);
  }

  /**
   * `POST /users/{userId}/email-change/confirm` (1.5 §1.3.3). The checks
   * and writes run in `applyConfirmation` (one transaction), which returns
   * an outcome instead of throwing: a wrong OTP, `user_inactive` and
   * `email_conflict` must be **committed** even though the client gets an
   * error, and a throw inside the transaction would roll them back.
   *
   * If nothing was committed (e.g. the database is down), the challenge is
   * untouched and can be confirmed again: 503.
   */
  async confirm(
    userId: string,
    dto: ConfirmEmailChangeDto,
  ): Promise<UserProfileSource> {
    const target = this.parseConfirmation(dto);
    if (!target) {
      this.audit.record({
        event: 'rejected',
        userId,
        method: EmailChangeChallengeMethod.MAGIC_LINK,
        reason: 'bad_token',
      });
      throw invalidChallengeError();
    }

    const outcome = await this.commitOr503(
      () => this.applyConfirmation(userId, target),
      userId,
    );

    if (outcome.confirmed) {
      this.audit.record({
        event: 'confirmed',
        userId,
        challengeId: target.challengeId,
        method: target.method,
      });
      return outcome.profile;
    }

    const { reason, consumedReason, attempts } = outcome;
    this.audit.record({
      event: CONFIRM_REFUSAL_EVENTS[reason],
      userId,
      challengeId: target.challengeId,
      method: target.method,
      reason,
      consumedReason,
      attempts,
    });

    switch (reason) {
      case 'consumed':
        throw consumedChallengeError(consumedReason ?? null);
      case 'attempts_exhausted':
        // The fifth wrong code itself is a 400; only the next request is 429.
        throw new BadRequestException(
          apiError(
            ErrorCode.BAD_REQUEST,
            EMAIL_CHANGE_ATTEMPTS_EXHAUSTED_MESSAGE,
          ),
        );
      case 'user_inactive':
        throw sessionNoLongerValidError();
      case 'email_conflict':
        throw new ConflictException(
          apiError(ErrorCode.CONFLICT, EMAIL_UNAVAILABLE_MESSAGE),
        );
      default:
        throw invalidChallengeError();
    }
  }

  /**
   * One transaction, in the order of 1.5 §1.3.3:
   * 1. Lock the user, then the challenge by id **and** owner (the order of
   *    every user/challenge transaction, so they never deadlock).
   * 2. Missing, or sent with the other method's body → 400.
   * 3. Already consumed → by its reason.
   * 4. Expired (`last_sent_at + 10 min`) → 400, the counter is not touched.
   * 5. User no longer `active` → consume as `user_inactive`, 401.
   * 6. The secret, compared in constant time. A wrong OTP is counted (the
   *    fifth consumes the challenge); a wrong link is not (32 random bytes
   *    can't be guessed).
   * 7. Match: the `UPDATE` under a savepoint. A unique conflict consumes the
   *    challenge as `email_conflict` (409); success as `confirmed` (200).
   */
  @Transactional()
  private async applyConfirmation(
    userId: string,
    target: ConfirmationTarget,
  ): Promise<ConfirmOutcome> {
    const user = await this.usersService.findByIdForUpdate(userId);
    const challenge = await this.challengeService.findByIdForUpdate(
      target.challengeId,
      userId,
    );
    if (!challenge) {
      return { confirmed: false, reason: 'not_found' };
    }
    if (challenge.method !== target.method) {
      return { confirmed: false, reason: 'wrong_method' };
    }
    if (challenge.consumedAt !== null) {
      return {
        confirmed: false,
        reason: 'consumed',
        consumedReason: challenge.consumedReason,
      };
    }
    if (this.challengeService.isExpired(challenge)) {
      return { confirmed: false, reason: 'expired' };
    }

    if (user?.status !== UserStatus.ACTIVE) {
      await this.challengeService.consume(
        challenge,
        EmailChangeChallengeConsumedReason.USER_INACTIVE,
      );
      return { confirmed: false, reason: 'user_inactive' };
    }

    if (!this.challengeService.secretMatches(challenge, target.secret)) {
      if (challenge.method !== EmailChangeChallengeMethod.OTP) {
        return { confirmed: false, reason: 'wrong_secret' };
      }
      const counted = await this.challengeService.registerWrongOtp(challenge);
      return {
        confirmed: false,
        reason:
          counted.consumedAt !== null ? 'attempts_exhausted' : 'wrong_secret',
        attempts: counted.attempts,
      };
    }

    const profile = await this.usersService.changeEmailOrConflict(
      userId,
      challenge.newEmail,
    );
    if (!profile) {
      await this.challengeService.consume(
        challenge,
        EmailChangeChallengeConsumedReason.EMAIL_CONFLICT,
      );
      return { confirmed: false, reason: 'email_conflict' };
    }

    await this.challengeService.consume(
      challenge,
      EmailChangeChallengeConsumedReason.CONFIRMED,
    );
    return { confirmed: true, profile };
  }

  /**
   * Which challenge, secret and method the body is for. Null for a token
   * that is not `challengeId.secret`: a 400 without a database query.
   */
  private parseConfirmation(
    dto: ConfirmEmailChangeDto,
  ): ConfirmationTarget | null {
    if (dto.token !== undefined) {
      const parsed = this.challengeService.parseMagicLinkToken(dto.token);
      return (
        parsed && { ...parsed, method: EmailChangeChallengeMethod.MAGIC_LINK }
      );
    }
    return {
      challengeId: dto.challengeId!,
      secret: dto.code!,
      method: EmailChangeChallengeMethod.OTP,
    };
  }

  /**
   * The access check already saw `active`, but the status may have changed
   * since; under the lock it cannot change until the commit. A blocked user
   * has no open challenge left (blocking consumes it as `user_inactive`).
   */
  private async lockActiveUser(userId: string): Promise<User> {
    const user = await this.usersService.findByIdForUpdate(userId);
    if (user?.status !== UserStatus.ACTIVE) {
      this.audit.record({ event: 'rejected', userId, reason: 'user_inactive' });
      throw sessionNoLongerValidError();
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

    this.audit.record({
      event: 'conflict',
      userId: user.id,
      reason: isCurrent ? 'same_email' : 'email_taken',
    });
    throw new ConflictException(
      apiError(ErrorCode.CONFLICT, EMAIL_UNAVAILABLE_MESSAGE),
    );
  }

  /** Logs why a resend was refused and throws the answer for that reason. */
  private rejectConsumed(challenge: EmailChangeChallenge): never {
    this.audit.record({
      event: 'rejected',
      userId: challenge.userId,
      challengeId: challenge.id,
      method: challenge.method,
      reason: 'consumed',
      consumedReason: challenge.consumedReason,
    });
    throw consumedChallengeError(challenge.consumedReason);
  }

  /** 429 with `retryAfterSeconds` while `last_sent_at + 60 s` is ahead. */
  private rejectIfTooSoon(challenge: EmailChangeChallenge): void {
    const retryAfterSeconds =
      this.challengeService.secondsUntilResend(challenge);
    if (retryAfterSeconds === 0) {
      return;
    }

    this.audit.record({
      event: 'rate_limited',
      userId: challenge.userId,
      challengeId: challenge.id,
      method: challenge.method,
      reason: 'too_soon',
      retryAfterSeconds,
    });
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
      // Error name only: the message may contain the query and its values.
      this.audit.record({
        event: 'unavailable',
        userId,
        reason: `database:${(error as Error).name}`,
      });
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
      this.audit.record({
        event: 'email_failed',
        userId: challenge.userId,
        challengeId: challenge.id,
        method: challenge.method,
        reason: `smtp:${code ?? name}`,
      });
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

    this.audit.record({
      event: 'email_sent',
      userId: challenge.userId,
      challengeId: challenge.id,
      method: challenge.method,
    });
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

/**
 * The answer for a challenge that is already consumed, the same for resend
 * and confirm (1.5 §1.3.2, §1.3.3):
 * - `attempts_exhausted` → 429: start a new email change;
 * - `admin_override`, `email_conflict` → 409: someone else decided;
 * - `replaced`, `confirmed`, `user_inactive` → 400, like a missing one.
 */
function consumedChallengeError(
  reason: EmailChangeChallengeConsumedReason | null,
): HttpException {
  switch (reason) {
    case EmailChangeChallengeConsumedReason.ATTEMPTS_EXHAUSTED:
      return new HttpException(
        apiError(
          ErrorCode.RATE_LIMIT_EXCEEDED,
          EMAIL_CHANGE_ATTEMPTS_EXHAUSTED_MESSAGE,
        ),
        HttpStatus.TOO_MANY_REQUESTS,
      );
    case EmailChangeChallengeConsumedReason.ADMIN_OVERRIDE:
    case EmailChangeChallengeConsumedReason.EMAIL_CONFLICT:
      return new ConflictException(
        apiError(ErrorCode.CONFLICT, EMAIL_CHANGE_CHALLENGE_CANCELLED_MESSAGE),
      );
    default:
      return invalidChallengeError();
  }
}

/** The audit event of each confirm refusal (theory 1.5 §1.5). */
const CONFIRM_REFUSAL_EVENTS: Record<
  Exclude<ConfirmOutcome, { confirmed: true }>['reason'],
  EmailChangeAuditEventName
> = {
  not_found: 'rejected',
  wrong_method: 'rejected',
  consumed: 'rejected',
  expired: 'expired',
  user_inactive: 'rejected',
  wrong_secret: 'incorrect_entry',
  attempts_exhausted: 'attempts_exhausted',
  email_conflict: 'conflict',
};

function invalidChallengeError(): BadRequestException {
  return new BadRequestException(
    apiError(ErrorCode.BAD_REQUEST, INVALID_EMAIL_CHANGE_CHALLENGE_MESSAGE),
  );
}

/** 401 `invalid_session`: the user stopped being `active` mid-flow. */
function sessionNoLongerValidError(): UnauthorizedException {
  return new UnauthorizedException(
    apiError(ErrorCode.INVALID_SESSION, 'Session is no longer valid'),
  );
}

interface ConfirmationTarget {
  challengeId: string;
  secret: string;
  /** Which body form was sent: `code` → OTP, `token` → magic link. */
  method: EmailChangeChallengeMethod;
}

/** What `applyConfirmation` decided; turned into a response after commit. */
type ConfirmOutcome =
  | { confirmed: true; profile: UserProfileSource }
  | {
      confirmed: false;
      reason:
        | 'not_found'
        | 'wrong_method'
        | 'consumed'
        | 'expired'
        | 'user_inactive'
        | 'wrong_secret'
        | 'attempts_exhausted'
        | 'email_conflict';
      consumedReason?: EmailChangeChallengeConsumedReason | null;
      /** Wrong OTP entries so far, for the log. */
      attempts?: number;
    };
