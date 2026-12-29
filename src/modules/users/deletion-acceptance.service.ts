import { randomBytes } from 'node:crypto';

import {
  ConflictException,
  HttpException,
  Injectable,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isUniqueViolation } from '@/core/database/pg-errors';
import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { UserRole } from '@/modules/rbac/user-role.entity';
import { DeletionAuditLogger } from './deletion-audit';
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
    private readonly erasers: UserDataEraserRegistry,
    private readonly audit: DeletionAuditLogger,
  ) {}

  /**
   * Accepts the deletion of `userId` with `jobId` (the client's
   * `Idempotency-Key`, already validated as 32 lowercase hex, or a generated
   * one if an admin sent none).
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
   * 3. Missing user → 404; `deleting` / `deleted` without a job → 503;
   *    a required eraser is not registered → 503 (the worker could not
   *    remove all the data, so nothing is accepted).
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
      this.audit.record('consistency_violation', { code: 'user_without_job' });
      throw new ServiceUnavailableException(
        apiError(ErrorCode.SERVICE_UNAVAILABLE, DELETION_CONSISTENCY_MESSAGE),
      );
    }
    this.assertErasersReady();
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

  /**
   * Admin `DELETE /users/{userId}` (1.6 §1.3.3, steps 5-11), after the
   * controller checked the rights. Returns the job to answer 202 with.
   *
   * A database error means nothing was committed: 503, and the client can
   * retry, with the same key or without one.
   */
  async acceptByAdmin(userId: string, jobId: string): Promise<DeletionJob> {
    let accepted: AdminAcceptance;
    try {
      accepted = await this.applyAdminAcceptance(userId, jobId);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new ServiceUnavailableException(
        apiError(ErrorCode.SERVICE_UNAVAILABLE, DELETION_CONSISTENCY_MESSAGE),
      );
    }

    this.auditAdminAcceptance(accepted, jobId);
    return accepted.job;
  }

  /**
   * After the commit, so a rolled-back acceptance is never logged:
   * - a new job → `admin_accepted` (`created`) and `user_deleting`;
   * - a `failed` job queued again → `admin_retry`;
   * - the same key again → `idempotent_repeat`;
   * - another key or none, the user's existing job → `admin_accepted` (`job_exists`).
   */
  private auditAdminAcceptance(
    { job, created, requeued }: AdminAcceptance,
    jobId: string,
  ): void {
    if (created) {
      this.audit.record('admin_accepted', { code: 'created' });
      this.audit.record('user_deleting');
    } else if (requeued) {
      this.audit.record('admin_retry');
    } else if (job.id === jobId) {
      this.audit.record('idempotent_repeat');
    } else {
      this.audit.record('admin_accepted', { code: 'job_exists' });
    }
  }

  /**
   * One transaction:
   * 5. The key is already another user's `jobId` → 409, before any lock.
   * 6-11. The shared `accept()`: 404, 409 (last `rbac@manage` holder),
   *    503 (`deleting` / `deleted` without a job, erasers not ready), or
   *    the job.
   * 7. An existing `failed` job goes back to `queued` (the admin's retry);
   *    any other existing job is returned unchanged.
   */
  @Transactional()
  private async applyAdminAcceptance(
    userId: string,
    jobId: string,
  ): Promise<AdminAcceptance> {
    const keyJob = await this.jobsRepository.findOne({ where: { id: jobId } });
    if (keyJob && keyJob.userId !== userId) {
      this.audit.record('key_conflict');
      throw new ConflictException(
        apiError(ErrorCode.CONFLICT, DELETION_KEY_CONFLICT_MESSAGE),
      );
    }

    const { job, created } = await this.accept(userId, jobId);
    if (job.status === DeletionJobStatus.FAILED) {
      // A retry that would run without all erasers is refused like a new one.
      this.assertErasersReady();
      return { job: await this.requeue(job), created, requeued: true };
    }
    return { job, created, requeued: false };
  }

  /**
   * The same job (same id, same tombstone) runs again from the start: due
   * now, no lease, no error, a fresh attempt counter. `finished_at` is
   * cleared too, since a `queued` job has not finished. The job row is
   * already locked by `accept()`. `update()` sets `updated_at`.
   */
  private async requeue(job: DeletionJob): Promise<DeletionJob> {
    const changes = {
      status: DeletionJobStatus.QUEUED,
      attempts: 0,
      leaseUntil: null,
      nextAttemptAt: new Date(),
      lastErrorCode: null,
      finishedAt: null,
    };
    await this.jobsRepository.update({ id: job.id }, changes);
    return Object.assign(job, changes);
  }

  /**
   * 503 while a module that stores user data has no registered eraser
   * (1.6 §1.4: "the mandatory eraser configuration is not ready"), the
   * same rule that fails readiness. Checked before any write, so the throw
   * rolls nothing back that matters: the user stays as they were and a
   * Self challenge stays usable.
   */
  private assertErasersReady(): void {
    if (this.erasers.missingRequired().length > 0) {
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Account deletion is temporarily unavailable',
        ),
      );
    }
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
        // A refusal, not a change: logged now, whatever the commit does.
        this.audit.record('key_conflict');
        throw new ConflictException(
          apiError(ErrorCode.CONFLICT, DELETION_KEY_CONFLICT_MESSAGE),
        );
      }
      throw error;
    }
  }
}

/** What the admin transaction did, for the audit after the commit. */
interface AdminAcceptance extends DeletionAcceptance {
  /** An existing `failed` job was queued again (the admin's retry). */
  requeued: boolean;
}
