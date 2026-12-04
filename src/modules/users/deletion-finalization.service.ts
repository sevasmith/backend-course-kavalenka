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
 * 1. Locks. `succeeded` job + `deleted` user → already done, return
 *    (idempotent). Otherwise the job must be `running` with this run's
 *    `attempts` (else the lease was taken over) and the user `deleting`.
 * 2. Rechecks that the profile photo object is gone.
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
  ) {}

  /**
   * Returns on success (also when the deletion was already finished);
   * throws `DeletionFinalizationError` for a known refusal and any other
   * error for a database problem.
   */
  @Transactional()
  async finalize(claimed: ClaimedDeletionJob): Promise<void> {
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
      return;
    }
    if (
      job.status !== DeletionJobStatus.RUNNING ||
      job.attempts !== claimed.attempts
    ) {
      // Another worker took the job over; the worker's fenced write drops
      // this run's result. Retryable, so nothing is marked `failed` here.
      throw new DeletionFinalizationError(
        'retryable_failure',
        DeletionWorkerErrorCode.FINALIZATION_FAILED,
      );
    }
    if (user.status !== UserStatus.DELETING) {
      throw this.consistencyViolation();
    }

    await this.assertPhotoGone(user.photoKey);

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
  }

  /**
   * The photo eraser deleted the object but left `photo_key`, so the key
   * is still here to check. `read`, not `delete`: deleting is the eraser's
   * job; this only proves it worked before the key is forgotten for good.
   *
   * This is one storage call while the rows are locked. The photo routes
   * don't accept a `deleting` user, so the only cost is a short wait for
   * other writers of this user or the RBAC policy.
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

  private consistencyViolation(): DeletionFinalizationError {
    return new DeletionFinalizationError(
      'permanent_failure',
      DeletionWorkerErrorCode.CONSISTENCY_VIOLATION,
    );
  }
}
