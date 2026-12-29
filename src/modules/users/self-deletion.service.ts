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
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import { DeletionAuditLogger } from './deletion-audit';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionChallengeSendLimiter } from './deletion-challenge-send-limiter';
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
import {
  DELETION_CONSISTENCY_MESSAGE,
  DELETION_KEY_CONFLICT_MESSAGE,
} from './deletion-job.types';
import type { ConfirmDeletionDto } from './dto/deletion-challenge.dto';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/**
 * Self account deletion (1.6 §1.3.1, §1.3.2): start a deletion challenge,
 * resend it, confirm it.
 *
 * Every write runs in one transaction that locks the user, then the
 * challenge, then the deletion job: the common order of all user /
 * challenge / job transactions, so two of them never deadlock. Confirm
 * takes the shared RBAC lock (policy state) before all of them, like every
 * acceptance. The email goes out only after the commit, to the user's
 * current address.
 *
 * The route checks the session, `users@delete` and Self before calling
 * `initiate`, `resend` and `confirm`; `findRepeat` runs before those checks.
 */
@Injectable()
export class SelfDeletionService {
  constructor(
    private readonly configService: ConfigService,
    private readonly usersService: UsersService,
    private readonly challengeService: DeletionChallengeService,
    private readonly mailService: MailService,
    private readonly policyChange: RbacPolicyChangeService,
    private readonly acceptance: DeletionAcceptanceService,
    private readonly sendLimiter: DeletionChallengeSendLimiter,
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
    private readonly audit: DeletionAuditLogger,
  ) {}

  /**
   * `POST /users/{userId}/deletion-challenge`. Replaces the user's open
   * challenge (as `replaced`) after the 60-second pause.
   */
  async initiate(userId: string): Promise<DeletionChallengeAccepted> {
    const created = await this.commitOr503(() => this.replaceChallenge(userId));
    // Logged after the commit: a rolled-back challenge never existed.
    if (created.replaced) {
      this.audit.record('challenge_consumed', {
        code: DeletionChallengeConsumedReason.REPLACED,
      });
    }
    this.audit.record('challenge_created', {
      method: created.challenge.method,
    });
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
    this.audit.record('challenge_resent', { method: rotated.challenge.method });
    return this.sendAndAccept(rotated);
  }

  /**
   * The idempotent repeat (1.6 §1.3.2, step 2), before any session or
   * permission check: a client whose 202 was lost retries with the same key
   * after its session has already stopped working (the user is `deleting`).
   *
   * - no job with this key → null: the caller goes on with the full chain;
   * - the key's job is this `userId`'s → that job (its current status), and
   *   nothing is created, retried or rechecked;
   * - the key's job is another user's → 409.
   *
   * The key is 128 random bits known only to the client that made it, so it
   * works like the `Deletion-Receipt`: it reveals only that job's status.
   * A database error → 503.
   */
  async findRepeat(userId: string, jobId: string): Promise<DeletionJob | null> {
    const job = await this.commitOr503(() =>
      this.jobsRepository.findOne({ where: { id: jobId } }),
    );
    if (job && job.userId !== userId) {
      this.audit.record('key_conflict');
      throw new ConflictException(
        apiError(ErrorCode.CONFLICT, DELETION_KEY_CONFLICT_MESSAGE),
      );
    }
    if (job) {
      this.audit.record('idempotent_repeat');
    }
    return job;
  }

  /**
   * `POST /users/{userId}/deletion-confirm` (1.6 §1.3.2, steps 4-11) with
   * `jobId` = the validated `Idempotency-Key`. Returns the accepted job: a
   * new `queued` one, or the user's existing job (`job_exists`).
   *
   * The checks and writes run in `applyConfirmation` (one transaction),
   * which returns an outcome instead of throwing: a wrong OTP and
   * `user_inactive` must be **committed** even though the client gets an
   * error, and a throw inside the transaction would roll them back. The
   * acceptance's own refusals (409) do throw: nothing was written yet, so
   * the rollback keeps the challenge usable.
   *
   * If nothing was committed (e.g. the database is down), the user stays
   * `active`, there is no job, the challenge can be confirmed again: 503.
   */
  async confirm(
    userId: string,
    jobId: string,
    dto: ConfirmDeletionDto,
  ): Promise<DeletionJob> {
    const target = this.parseConfirmation(dto);
    if (!target) {
      throw invalidChallengeError();
    }

    const outcome = await this.commitOr503(() =>
      this.applyConfirmation(userId, jobId, target),
    );
    // After the commit, so only what really happened is logged.
    this.auditConfirmation(outcome, target.method);
    if (outcome.accepted) {
      return outcome.job;
    }

    switch (outcome.reason) {
      case 'consumed':
        throw consumedChallengeError(outcome.consumedReason ?? null);
      case 'attempts_exhausted':
        // The fifth wrong code itself is a 400; only the next request is 429.
        throw new BadRequestException(
          apiError(ErrorCode.BAD_REQUEST, DELETION_ATTEMPTS_EXHAUSTED_MESSAGE),
        );
      case 'user_inactive':
        throw sessionNoLongerValidError();
      default:
        throw invalidChallengeError();
    }
  }

  /** The audit events of one committed confirm (1.6 §1.5). */
  private auditConfirmation(
    outcome: ConfirmOutcome,
    method: DeletionChallengeMethod,
  ): void {
    if (outcome.accepted) {
      switch (outcome.kind) {
        case 'repeat':
          this.audit.record('idempotent_repeat');
          return;
        case 'created':
          this.audit.record('challenge_consumed', {
            code: DeletionChallengeConsumedReason.CONFIRMED,
            method,
          });
          this.audit.record('self_accepted', { code: 'created', method });
          this.audit.record('user_deleting');
          return;
        case 'existing':
          this.audit.record('challenge_consumed', {
            code: DeletionChallengeConsumedReason.JOB_EXISTS,
            method,
          });
          this.audit.record('self_accepted', { code: 'job_exists', method });
          return;
        default:
          // The challenge was already consumed as `job_exists`.
          this.audit.record('self_accepted', { code: 'job_exists', method });
          return;
      }
    }

    switch (outcome.reason) {
      case 'expired':
        this.audit.record('challenge_expired', { method });
        return;
      case 'user_inactive':
        this.audit.record('challenge_consumed', {
          code: DeletionChallengeConsumedReason.USER_INACTIVE,
          method,
        });
        return;
      case 'wrong_secret':
        this.audit.record('challenge_incorrect_entry', {
          code: 'wrong_secret',
          method,
        });
        return;
      case 'attempts_exhausted':
        this.audit.record('challenge_incorrect_entry', {
          code: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
          method,
        });
        this.audit.record('challenge_consumed', {
          code: DeletionChallengeConsumedReason.ATTEMPTS_EXHAUSTED,
          method,
        });
        return;
      default:
        // `not_found`, `wrong_method`, `consumed`.
        this.audit.record('challenge_rejected', {
          code: outcome.reason,
          method,
        });
    }
  }

  /**
   * One transaction, in the order of 1.6 §1.3.2:
   * 4. The shared RBAC lock, then the user, then the challenge by id **and**
   *    owner (another user's challenge looks like a missing one).
   * 5. Missing, or sent with the other method's body → 400; consumed → by
   *    its reason, except `job_exists` → the user's job (202); expired
   *    (`last_sent_at + 10 min`) → 400, the counter is not touched.
   * 6. User no longer `active` → consume as `user_inactive`, 401.
   * 7. The secret, in constant time. A wrong OTP is counted (the fifth
   *    consumes the challenge); a wrong link is not (32 random bytes can't
   *    be guessed).
   * 8-11. The shared acceptance step (it locks the job after the user). The
   *    user already had a job → consume as `job_exists`, return that job;
   *    otherwise consume as `confirmed` and return the new job.
   */
  @Transactional()
  private async applyConfirmation(
    userId: string,
    jobId: string,
    target: ConfirmationTarget,
  ): Promise<ConfirmOutcome> {
    await this.policyChange.lockPolicy();
    const user = await this.usersService.findByIdForUpdate(userId);
    const challenge = await this.challengeService.findByIdForUpdate(
      target.challengeId,
      userId,
    );

    // Step 2 again, now under the locks: a concurrent request with the same
    // key may have committed after our `findRepeat` (a double-click or a
    // client retry). Its challenge is now `confirmed`, so without this check
    // the repeat would get 400 instead of its job. Locked third (user →
    // challenge → job), like the rest of the order.
    const ownJob = await this.findJobForUpdate(userId);
    if (ownJob?.id === jobId) {
      return { accepted: true, job: ownJob, kind: 'repeat' };
    }

    if (!challenge) {
      return { accepted: false, reason: 'not_found' };
    }
    if (challenge.method !== target.method) {
      return { accepted: false, reason: 'wrong_method' };
    }
    if (challenge.consumedAt !== null) {
      if (
        challenge.consumedReason === DeletionChallengeConsumedReason.JOB_EXISTS
      ) {
        return {
          accepted: true,
          job: await this.findExistingJob(userId),
          kind: 'already_job_exists',
        };
      }
      return {
        accepted: false,
        reason: 'consumed',
        consumedReason: challenge.consumedReason,
      };
    }
    if (this.challengeService.isExpired(challenge)) {
      return { accepted: false, reason: 'expired' };
    }

    if (user?.status !== UserStatus.ACTIVE) {
      await this.challengeService.consume(
        challenge,
        DeletionChallengeConsumedReason.USER_INACTIVE,
      );
      return { accepted: false, reason: 'user_inactive' };
    }

    if (!this.challengeService.secretMatches(challenge, target.secret)) {
      if (challenge.method !== DeletionChallengeMethod.OTP) {
        return { accepted: false, reason: 'wrong_secret' };
      }
      const counted = await this.challengeService.registerWrongOtp(challenge);
      return {
        accepted: false,
        reason:
          counted.consumedAt !== null ? 'attempts_exhausted' : 'wrong_secret',
      };
    }

    // Throws 409 (last `rbac@manage` holder, key of another user's job) or
    // a database error before any write: all rolled back.
    const { job, created } = await this.acceptance.accept(userId, jobId);
    await this.challengeService.consume(
      challenge,
      created
        ? DeletionChallengeConsumedReason.CONFIRMED
        : DeletionChallengeConsumedReason.JOB_EXISTS,
    );
    return { accepted: true, job, kind: created ? 'created' : 'existing' };
  }

  /**
   * The job a `job_exists` challenge points to. Jobs are never deleted, so
   * a missing one is a consistency violation: 503, not repaired here.
   */
  private async findExistingJob(userId: string): Promise<DeletionJob> {
    const job = await this.findJobForUpdate(userId);
    if (!job) {
      this.audit.record('consistency_violation', {
        code: 'challenge_without_job',
      });
      throw new ServiceUnavailableException(
        apiError(ErrorCode.SERVICE_UNAVAILABLE, DELETION_CONSISTENCY_MESSAGE),
      );
    }
    return job;
  }

  /**
   * Which challenge, secret and method the body is for. Null for a token
   * that is not `challengeId.secret`: a 400 without a database query.
   */
  private parseConfirmation(
    dto: ConfirmDeletionDto,
  ): ConfirmationTarget | null {
    if (dto.token !== undefined) {
      const parsed = this.challengeService.parseMagicLinkToken(dto.token);
      return (
        parsed && { ...parsed, method: DeletionChallengeMethod.MAGIC_LINK }
      );
    }
    return {
      challengeId: dto.challengeId!,
      secret: dto.code!,
      method: DeletionChallengeMethod.OTP,
    };
  }

  /**
   * One transaction (1.6 §1.3.1, initiation):
   * 1. Lock the user, then the open challenge, then the deletion job.
   * 2. A job exists → 409, no email.
   * 3. User no longer `active` → 401.
   * 4. Open challenge inside the 60-second pause → 429.
   * 5. The hourly email budget (5 per user, shared with resend) → 429.
   * 6. Consume the open challenge as `replaced`, then insert the new one:
   *    the partial unique index allows only one unconsumed challenge per
   *    user.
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
    }
    // Last check, before any write: only a request that will send an email
    // spends a slot.
    await this.sendLimiter.consume(userId);
    if (previous) {
      await this.challengeService.consume(
        previous,
        DeletionChallengeConsumedReason.REPLACED,
      );
    }

    // The server picks the method; the client never chooses it.
    const method = this.configService.get('DELETION_CONFIRMATION_METHOD');
    const created = await this.challengeService.create(userId, method);
    return { ...created, email: user.email, replaced: previous !== null };
  }

  /**
   * One transaction (1.6 §1.3.1, resend): lock the user, then the challenge
   * by id and owner; reject a consumed one by its reason, one inside the
   * pause, and a user over the hourly email budget (shared with initiate);
   * then a new secret in the same row. An expired TTL is fine:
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
    await this.sendLimiter.consume(userId);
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
    this.audit.record('rate_limited', { code: 'resend_too_soon' });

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
      // Never the SMTP error text: it can contain the address.
      this.audit.record('challenge_email_failed', {
        code: 'smtp_unavailable',
        method: challenge.method,
      });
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

interface ConfirmationTarget {
  challengeId: string;
  secret: string;
  /** Which body form was sent: `code` → OTP, `token` → magic link. */
  method: DeletionChallengeMethod;
}

/** What `applyConfirmation` decided; turned into a response after commit. */
type ConfirmOutcome =
  | {
      accepted: true;
      job: DeletionJob;
      /**
       * `repeat`: this key's job, committed by a concurrent request;
       * `created`: a new job; `existing`: the user already had a job;
       * `already_job_exists`: the challenge was consumed as `job_exists`.
       */
      kind: 'repeat' | 'created' | 'existing' | 'already_job_exists';
    }
  | {
      accepted: false;
      reason:
        | 'not_found'
        | 'wrong_method'
        | 'consumed'
        | 'expired'
        | 'user_inactive'
        | 'wrong_secret'
        | 'attempts_exhausted';
      consumedReason?: DeletionChallengeConsumedReason | null;
    };

/**
 * What the transaction hands to the send step: the challenge, its plain
 * secret and the user's current email, read under the user lock.
 */
interface ChallengeToSend extends CreatedDeletionChallenge {
  email: string;
  /** Initiate only: an open challenge was consumed as `replaced`. */
  replaced?: boolean;
}
