import { randomBytes } from 'node:crypto';

import {
  ConflictException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/pg-errors';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { UserRole } from '@/modules/rbac/user-role.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionChallengeConsumedReason } from './deletion-challenge.types';
import { DeletionJob } from './deletion-job.entity';
import {
  DELETION_CONSISTENCY_MESSAGE,
  DELETION_KEY_CONFLICT_MESSAGE,
  DeletionAcceptance,
  DeletionJobStatus,
} from './deletion-job.types';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/** 16 random bytes → 32 hex characters, like the `jobId`. */
const TOMBSTONE_RANDOM_BYTES = 16;

/** The statuses a deletion can start from (1.6 §1.3.3, step 9). */
const ACCEPTABLE_STATUSES: readonly UserStatus[] = [
  UserStatus.PENDING,
  UserStatus.ACTIVE,
  UserStatus.BLOCKED,
];

/**
 * Only these can hold rights that count for the `rbac@manage` rule
 * (1.6 §1.3.3, step 8). A `pending` user never logged in.
 */
const RBAC_CHECKED_STATUSES: readonly UserStatus[] = [
  UserStatus.ACTIVE,
  UserStatus.BLOCKED,
];

/**
 * `deleted.<32 hex>@example.invalid`: random, never derived from the email
 * (`.invalid` is reserved by RFC 2606, so it can't reach a real mailbox).
 */
export function generateTombstoneEmail(): string {
  return `deleted.${randomBytes(TOMBSTONE_RANDOM_BYTES).toString('hex')}@example.invalid`;
}

/**
 * The shared deletion-acceptance step (1.6 §1.3.2 steps 9-11, §1.3.3 steps
 * 6-11), used by Self confirm and by the admin `DELETE /users/{userId}`.
 * It blocks access at once and creates the job; the worker does the rest.
 *
 * Lock order: shared RBAC lock (policy state) → user → job. It is the same
 * order as blocking and RBAC changes, so they can't deadlock.
 */
@Injectable()
export class DeletionAcceptanceService {
  constructor(
    private readonly usersService: UsersService,
    private readonly policyChange: RbacPolicyChangeService,
    private readonly challengeService: DeletionChallengeService,
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
    @InjectRepository(UserRole)
    private readonly userRolesRepository: Repository<UserRole>,
  ) {}

  /**
   * Accepts the deletion of `userId` with `jobId` (the client's
   * `Idempotency-Key`, already validated as 32 lowercase hex).
   *
   * `@Transactional()` joins the caller's transaction if there is one
   * (`typeorm-transactional` keeps it in async context), otherwise opens its
   * own. Self confirm calls it inside its transaction, after locking and
   * checking the challenge, and then consumes that challenge as `confirmed`
   * in the same commit. A caller that locks rows before this call must take
   * `RbacPolicyChangeService.lockPolicy()` first, then the user: locking
   * them again here is a no-op in the same transaction.
   *
   * 1. Lock the policy state, the user, then the user's job.
   * 2. A job exists → `{ created: false, job }`, nothing changed.
   * 3. Missing user → 404; `deleting` / `deleted` without a job → 503.
   * 4. `active` / `blocked` holder of `rbac@manage` without another active
   *    holder → 409, before any write.
   * 5. Insert the job (`queued`, `attempts = 0`, `next_attempt_at = now`,
   *    random tombstone); a `jobId` taken by another user → 409.
   * 6. Set `deleting` (and `updated_at`), delete the user's `user_roles`,
   *    `rbac_policy_state.version + 1`.
   * 7. Consume the open login and email-change challenges as
   *    `user_inactive` and the open deletion challenge as `job_exists`.
   *
   * Any throw rolls everything back. An error that isn't an
   * `HttpException` means nothing was committed: callers map it to 503.
   */
  @Transactional()
  async accept(userId: string, jobId: string): Promise<DeletionAcceptance> {
    await this.policyChange.lockPolicy();
    const user = await this.usersService.findByIdForUpdate(userId);
    if (!user) {
      throw new NotFoundException(
        apiError(ErrorCode.NOT_FOUND, 'User not found'),
      );
    }

    const existing = await this.findJobForUpdate(user.id);
    if (existing) {
      return { job: existing, created: false };
    }
    if (!ACCEPTABLE_STATUSES.includes(user.status)) {
      throw new ServiceUnavailableException(
        apiError(ErrorCode.SERVICE_UNAVAILABLE, DELETION_CONSISTENCY_MESSAGE),
      );
    }
    if (RBAC_CHECKED_STATUSES.includes(user.status)) {
      await this.policyChange.assertOtherActiveRbacManager(user.id);
    }

    const job = await this.insertJob(user, jobId);

    await this.usersService.updateStatus(user.id, UserStatus.DELETING);
    await this.userRolesRepository.delete({ userId: user.id });
    await this.policyChange.bumpVersionLocked();

    await this.usersService.consumeChallengesOfInactiveUser(user.id);
    await this.challengeService.consumeAllForUser(
      user.id,
      DeletionChallengeConsumedReason.JOB_EXISTS,
    );

    return { job, created: true };
  }

  /** The user's job, locked. `user_id` is unique, so there is at most one. */
  private findJobForUpdate(userId: string): Promise<DeletionJob | null> {
    return this.jobsRepository.findOne({
      where: { userId },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /**
   * `insert`, not `save`: with a given primary key `save` would first look
   * the row up and could UPDATE another user's job with the same key.
   * TypeORM fills `createdAt` / `updatedAt` from `RETURNING`.
   *
   * Under the user lock this user has no job, so a unique violation means
   * the `jobId` (primary key) belongs to another user's job: 409. (A
   * tombstone clash would need two equal 128-bit random values.)
   */
  private async insertJob(user: User, jobId: string): Promise<DeletionJob> {
    const job = this.jobsRepository.create({
      id: jobId,
      userId: user.id,
      status: DeletionJobStatus.QUEUED,
      tombstoneEmail: generateTombstoneEmail(),
      attempts: 0,
      leaseUntil: null,
      nextAttemptAt: new Date(),
      lastErrorCode: null,
      finishedAt: null,
    });
    try {
      await this.jobsRepository.insert(job);
      return job;
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException(
          apiError(ErrorCode.CONFLICT, DELETION_KEY_CONFLICT_MESSAGE),
        );
      }
      throw error;
    }
  }
}
