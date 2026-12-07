import { Inject, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ErasureFailureCode } from '@/core/erasure/user-data-eraser.types';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { LoginChallenge } from '@/modules/auth/login-challenge.entity';
import { RegistrationChallenge } from '@/modules/auth/registration-challenge.entity';
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { UserRole } from '@/modules/rbac/user-role.entity';
import { DeletionAuditLogger } from './deletion-audit';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionJob } from './deletion-job.entity';
import {
  DeletionJobStatus,
  DeletionWorkerErrorCode,
} from './deletion-job.types';
import type { ClaimedDeletionJob } from './deletion-job.types';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { User } from './user.entity';
import { UserStatus } from './user.types';
import { UsersService } from './users.service';

/**
 * A known reason the finalization refused to finish. The worker records
 * `outcome` and `code` on the job. Thrown (not returned) so the
 * transaction rolls back. The message is fixed text: no ids, keys or PII.
 *
 * Every refusal is a `retryable_failure`: a finalization that did not
 * commit is retried with the same limit and pause (1.6 §1.3.5, step 6).
 * `outcome` stays in the type so the worker handles it like an eraser
 * result.
 */
export class DeletionFinalizationError extends Error {
  constructor(
    readonly outcome: 'retryable_failure' | 'permanent_failure',
    readonly code: ErasureFailureCode | DeletionWorkerErrorCode,
  ) {
    super(`Deletion finalization refused: ${code}`);
    this.name = 'DeletionFinalizationError';
  }
}

/**
 * The final anonymization transaction of a user deletion (1.6 §1.3.6).
 * The worker calls it after every eraser succeeded.
 *
 * Lock order: policy state → user → job, the same as acceptance, blocking
 * and RBAC changes, so they can't deadlock.
 *
 * 1. Before the transaction: reads `photo_key` and rechecks in storage that
 *    the photo object is gone. Storage is slow compared with the database,
 *    and `lockPolicy()` is the one lock every RBAC change, block and
 *    deletion acceptance waits for, so no storage call happens under it.
 * 2. Locks. `succeeded` job + `deleted` user → already done, return
 *    (idempotent). Otherwise the job must be `running` with this run's
 *    `attempts` (else the lease was taken over), the user `deleting`, and
 *    `photo_key` the same one checked in step 1.
 * 3. Deletes the user's registration, login, email-change and deletion
 *    challenges.
 * 4. Deletes the remaining `user_roles`; bumps the RBAC version only if
 *    rows were actually deleted.
 * 5. Moves the job's tombstone into `users.email`, clears `display_name`,
 *    `photo_key`, `password_hash`, sets `deleted`.
 * 6. Marks the job `succeeded` with `finished_at`, clears the lease.
 *
 * The old email is free for registration only once this commits. Any
 * throw rolls everything back and the worker retries the job.
 */
@Injectable()
export class DeletionFinalizationService {
  constructor(
    private readonly usersService: UsersService,
    private readonly policyChange: RbacPolicyChangeService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @InjectRepository(DeletionJob)
    private readonly jobsRepository: Repository<DeletionJob>,
    @InjectRepository(UserRole)
    private readonly userRolesRepository: Repository<UserRole>,
    @InjectRepository(RegistrationChallenge)
    private readonly registrationChallenges: Repository<RegistrationChallenge>,
    @InjectRepository(LoginChallenge)
    private readonly loginChallenges: Repository<LoginChallenge>,
    @InjectRepository(EmailChangeChallenge)
    private readonly emailChangeChallenges: Repository<EmailChangeChallenge>,
    @InjectRepository(DeletionChallenge)
    private readonly deletionChallenges: Repository<DeletionChallenge>,
    private readonly audit: DeletionAuditLogger,
  ) {}

  /**
   * Returns on success (also when the deletion was already finished);
   * throws `DeletionFinalizationError` for a known refusal and any other
   * error for a database or storage problem.
   */
  async finalize(claimed: ClaimedDeletionJob): Promise<void> {
    const checkedPhotoKey = await this.findPhotoKey(claimed.userId);
    await this.assertPhotoGone(checkedPhotoKey);
    const anonymized = await this.anonymize(claimed, checkedPhotoKey);
    // After the commit: the user really is `deleted` now. A repeated run
    // that found the work already done logs nothing new.
    if (anonymized) {
      this.audit.record('user_deleted');
    }
  }

  /**
   * Unlocked read, outside any transaction. A missing user gives `null`;
   * the transaction then reports it as a consistency violation.
   */
  private async findPhotoKey(userId: string): Promise<string | null> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: { id: true, photoKey: true },
    });
    return user?.photoKey ?? null;
  }

  /**
   * Steps 2-6, in one transaction. True when this run anonymized the user,
   * false when an earlier run already had.
   */
  @Transactional()
  private async anonymize(
    claimed: ClaimedDeletionJob,
    checkedPhotoKey: string | null,
  ): Promise<boolean> {
    await this.policyChange.lockPolicy();
    const user = await this.usersService.findByIdForUpdate(claimed.userId);
    const job = await this.jobsRepository.findOne({
      where: { id: claimed.id },
      lock: { mode: 'pessimistic_write' },
    });
    if (!user || !job) {
      throw this.consistencyViolation();
    }

    if (
      job.status === DeletionJobStatus.SUCCEEDED &&
      user.status === UserStatus.DELETED
    ) {
      return false;
    }
    if (
      job.status !== DeletionJobStatus.RUNNING ||
      job.attempts !== claimed.attempts
    ) {
      // Another worker took the job over; the worker's fenced write drops
      // this run's result.
      throw new DeletionFinalizationError(
        'retryable_failure',
        DeletionWorkerErrorCode.FINALIZATION_FAILED,
      );
    }
    if (user.status !== UserStatus.DELETING) {
      throw this.consistencyViolation();
    }
    // The photo routes refuse a `deleting` user, so the key can't change
    // after acceptance. If it did anyway, the check above proved nothing
    // about the new object: the next run erases and checks it again.
    if (user.photoKey !== checkedPhotoKey) {
      throw new DeletionFinalizationError(
        'retryable_failure',
        DeletionWorkerErrorCode.PHOTO_STILL_PRESENT,
      );
    }

    await this.registrationChallenges.delete({ userId: user.id });
    await this.loginChallenges.delete({ userId: user.id });
    await this.emailChangeChallenges.delete({ userId: user.id });
    await this.deletionChallenges.delete({ userId: user.id });

    // Acceptance already deleted the roles; a row here means a role was
    // assigned in between (a bug), so the policy has to be reloaded.
    const roles = await this.userRolesRepository.delete({ userId: user.id });
    if (roles.affected) {
      await this.policyChange.bumpVersionLocked();
    }

    // The CHECK on `users` refuses `deleted` with any PII left.
    await this.usersRepository.update(user.id, {
      email: job.tombstoneEmail,
      displayName: null,
      photoKey: null,
      passwordHash: null,
      status: UserStatus.DELETED,
    });

    await this.jobsRepository.update(
      { id: job.id },
      {
        status: DeletionJobStatus.SUCCEEDED,
        finishedAt: () => 'now()',
        leaseUntil: null,
        nextAttemptAt: null,
      },
    );
    return true;
  }

  /**
   * The photo eraser deleted the object but left `photo_key`, so the key
   * is still here to check. `read`, not `delete`: deleting is the eraser's
   * job; this only proves it worked before the key is forgotten for good.
   * Runs before any lock is taken (see the class comment).
   */
  private async assertPhotoGone(photoKey: string | null): Promise<void> {
    if (!photoKey) {
      return;
    }
    let status: 'found' | 'not_found' | 'unavailable';
    try {
      const result = await this.storage.read(photoKey);
      if (result.status === 'found') {
        result.stream.destroy();
      }
      status = result.status;
    } catch {
      status = 'unavailable';
    }

    if (status === 'not_found') {
      return;
    }
    throw new DeletionFinalizationError(
      'retryable_failure',
      status === 'found'
        ? DeletionWorkerErrorCode.PHOTO_STILL_PRESENT
        : ErasureFailureCode.STORAGE_UNAVAILABLE,
    );
  }

  /**
   * The user is missing or not `deleting`, or the job is missing. Logged
   * here, where it is found; the worker then logs the retry or failure.
   */
  private consistencyViolation(): DeletionFinalizationError {
    this.audit.record('consistency_violation', {
      code: DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
    });
    return new DeletionFinalizationError(
      'retryable_failure',
      DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
    );
  }
}
