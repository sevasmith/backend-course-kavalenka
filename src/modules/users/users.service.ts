import {
  ConflictException,
  HttpException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { User } from './user.entity';
import { IsNull, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';
import { isUniqueViolation } from '@/core/database/pg-errors';
import { StorageCleanupJob } from '@/core/storage/storage-cleanup-job.entity';
import { StorageCleanupJobReason } from '@/core/storage/storage-cleanup-job.types';
import { LoginChallenge } from '@/modules/auth/login-challenge.entity';
import { LoginChallengeConsumedReason } from '@/modules/auth/login-challenge.types';
import { RbacPolicyChangeService } from '@/modules/rbac/rbac-policy-change.service';
import { UserStatus } from './user.types';
import type { CreateUserData, UserProfileChanges } from './user.types';
import { UserProfileSource } from './dto/user-profile.dto';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionChallengeConsumedReason } from './deletion-challenge.types';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeConsumedReason } from './email-change-challenge.types';
import { UsersReadUnavailableError } from './users-read-audit';
import {
  UsersChangeEvent,
  UsersWriteAuditLogger,
  UsersWriteOperation,
  UsersWriteUnavailableError,
} from './users-write-audit';

/**
 * What a write transaction returns: the route's answer, plus the change
 * events to log once it has committed.
 */
interface CommittedChange<T> {
  value: T;
  events: UsersChangeEvent[];
}

/** What the photo route needs to decide: no email, name or timestamps. */
export type UserPhotoRef = Pick<User, 'id' | 'status' | 'photoKey'>;

/** The columns of the safe profile: never `password_hash`. */
/** Fixed name: never built from input, so safe to put into the SQL. */
const EMAIL_CHANGE_SAVEPOINT = 'email_change_update';

const PROFILE_COLUMNS = {
  id: true,
  email: true,
  displayName: true,
  photoKey: true,
  status: true,
  createdAt: true,
  updatedAt: true,
} as const;

/**
 * The statuses a profile can be changed in (theory 1.5 §1.3.1, step 7).
 * `pending` isn't confirmed yet; `deleting` and `deleted` are on their way
 * out. Changing them is a 409, not a 404: the user exists.
 */
const EDITABLE_STATUSES: readonly UserStatus[] = [
  UserStatus.ACTIVE,
  UserStatus.BLOCKED,
];

/** The target is `pending`, `deleting` or `deleted`: 409 `conflict`. */
export class UserNotEditableError extends ConflictException {
  constructor() {
    super('The user cannot be changed in the current status');
  }
}

/** Another user already has this email: 409 `conflict`. */
export class EmailTakenError extends ConflictException {
  constructor() {
    super('The email is already in use');
  }
}

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User) private readonly usersRepository: Repository<User>,
    // Blocking takes the shared RBAC lock and checks the `rbac@manage` rule.
    private readonly policyChange: RbacPolicyChangeService,
    // The repositories, not the auth services: `AuthModule` already imports
    // `UsersModule`, so importing it back would be a cycle.
    @InjectRepository(LoginChallenge)
    private readonly loginChallengesRepository: Repository<LoginChallenge>,
    @InjectRepository(EmailChangeChallenge)
    private readonly emailChallengesRepository: Repository<EmailChangeChallenge>,
    private readonly deletionChallenges: DeletionChallengeService,
    // A replaced photo's object is deleted later by the cleanup worker.
    @InjectRepository(StorageCleanupJob)
    private readonly cleanupJobsRepository: Repository<StorageCleanupJob>,
    private readonly audit: UsersWriteAuditLogger,
  ) {}

  async createUser(data: CreateUserData): Promise<User> {
    const user = this.usersRepository.create(data);

    try {
      return await this.usersRepository.save(user);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Email is already registered');
      }
      throw error;
    }
  }

  findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { email } });
  }

  /**
   * Locks the user row until the transaction ends, so the status cannot change
   * between the check and the update. Must be called inside a transaction.
   *
   * `FOR NO KEY UPDATE`, not `FOR UPDATE`: it still blocks other writers of
   * this row, but not the foreign key checks of inserts that reference it
   * (e.g. `user_roles`), so those don't wait for nothing. Enough here, because
   * the id is never changed.
   *
   * The lock mode does not prevent deadlocks: an admin role change also locks
   * this row (`FOR SHARE`), and that one does conflict. The lock order does:
   * RBAC policy state (`RbacPolicyChangeService.lockPolicy()`), then the user,
   * then the user's challenges. A transaction that needs the policy lock must
   * take it before calling this.
   */
  findByIdForUpdate(id: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { id },
      lock: { mode: 'for_no_key_update' },
    });
  }

  /**
   * Only `id` and `status`, without a lock: refresh (and later the access
   * check) needs nothing else to decide, and never loads the password hash.
   */
  findStatusById(id: string): Promise<Pick<User, 'id' | 'status'> | null> {
    return this.usersRepository.findOne({
      where: { id },
      select: { id: true, status: true },
    });
  }

  async updateStatus(id: string, status: UserStatus): Promise<void> {
    await this.usersRepository.update(id, { status });
  }

  /**
   * Only the columns of the safe profile, so `password_hash` is never loaded.
   * `null` when there is no such user.
   */
  findProfileById(id: string): Promise<UserProfileSource | null> {
    return this.readById(id, 'profile', PROFILE_COLUMNS);
  }

  /**
   * Whether a user with this id is in `users`, whatever their status: a
   * `deleted` user is anonymized but still there (1.6). Reads only `id`.
   * Used by admin routes about another user (2.3 history) for their 404.
   */
  async existsById(id: string): Promise<boolean> {
    return (await this.readById(id, 'lookup', { id: true })) !== null;
  }

  /** Only what the photo route needs to decide whether to touch storage. */
  findPhotoRefById(id: string): Promise<UserPhotoRef | null> {
    return this.readById(id, 'photo', {
      id: true,
      status: true,
      photoKey: true,
    });
  }

  /**
   * `PATCH /users/{userId}` after the rights checks (theory 1.5 §1.3.1,
   * steps 6-13). Everything runs in one transaction, so any error leaves the
   * user and the challenges as they were.
   *
   * 1. Blocking only: take the shared RBAC lock **first**, so blocking and
   *    RBAC changes run one at a time (lock order: policy state, then user).
   * 2. Lock the user row: 404 if missing, 409 unless `active` / `blocked`.
   * 3. Keep only the fields whose value really changes. Nothing left: return
   *    the profile as it is, without touching `updatedAt`.
   * 4. `active` -> `blocked`: 409 if it would leave no active `rbac@manage`
   *    holder.
   * 5. One `UPDATE` of the changed columns (TypeORM sets `updated_at`).
   *    A taken email hits the unique index: 409.
   * 6. Consume the challenges the change makes stale.
   */
  updateProfile(
    id: string,
    changes: UserProfileChanges,
  ): Promise<UserProfileSource> {
    return this.commitChange('profile_update', id, () =>
      this.updateProfileInTransaction(id, changes),
    );
  }

  @Transactional()
  private async updateProfileInTransaction(
    id: string,
    changes: UserProfileChanges,
  ): Promise<CommittedChange<UserProfileSource>> {
    // Not a UUID: can't exist, and Postgres would fail the cast.
    if (!isUUID(id)) {
      throw new NotFoundException('User not found');
    }

    if (changes.status === UserStatus.BLOCKED) {
      await this.policyChange.lockPolicy();
    }

    const user = await this.lockEditableUser(id);

    const changed = this.changedFields(user, changes);
    if (Object.keys(changed).length === 0) {
      return { value: this.toProfileSource(user), events: [] };
    }

    const isBlocking = changed.status === UserStatus.BLOCKED;
    if (isBlocking) {
      await this.policyChange.assertOtherActiveRbacManager(user.id);
    }

    try {
      await this.usersRepository.update(user.id, changed);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new EmailTakenError();
      }
      throw error;
    }

    // An email change first: a pending Self change must not overwrite the
    // admin's decision later. If the same PATCH also blocks, the challenge
    // is already consumed and keeps the `admin_override` reason.
    if (changed.email !== undefined) {
      await this.consumeEmailChallenges(
        user.id,
        EmailChangeChallengeConsumedReason.ADMIN_OVERRIDE,
      );
    }
    if (isBlocking) {
      // A blocked user can't finish a login or an email change. Access and
      // refresh already stop working through the status check.
      await this.consumeChallengesOfInactiveUser(user.id);
      // Nor a deletion: without this, a code emailed before the block would
      // work again after an unblock.
      await this.deletionChallenges.consumeAllForUser(
        user.id,
        DeletionChallengeConsumedReason.USER_INACTIVE,
      );
    }

    // `active` <-> `blocked` (theory 1.5 §1.5): the only status change a
    // PATCH can make.
    const events: UsersChangeEvent[] =
      changed.status !== undefined
        ? [
            {
              event: 'status_changed',
              targetUserId: user.id,
              from: user.status,
              to: changed.status,
            },
          ]
        : [];
    return { value: await this.reloadProfile(user.id), events };
  }

  /**
   * `PUT /users/{userId}/photo` after the new object is already in storage
   * (1.5 §1.3.4, saving steps 3-5). One transaction:
   *
   * 1. Lock the user: 404 if missing, 409 unless `active` / `blocked`.
   * 2. Point `photo_key` at the new object (TypeORM sets `updated_at`).
   * 3. If there was an old photo, queue its deletion as a `photo_replaced`
   *    cleanup job. In the same transaction: the old key is never lost,
   *    and never deleted while the profile still points to it.
   *
   * Any error rolls everything back; the caller then removes the new object.
   */
  replacePhoto(id: string, photoKey: string): Promise<UserProfileSource> {
    return this.commitChange('photo_replace', id, () =>
      this.replacePhotoInTransaction(id, photoKey),
    );
  }

  @Transactional()
  private async replacePhotoInTransaction(
    id: string,
    photoKey: string,
  ): Promise<CommittedChange<UserProfileSource>> {
    if (!isUUID(id)) {
      throw new NotFoundException('User not found');
    }

    const user = await this.lockEditableUser(id);
    const oldPhotoKey = user.photoKey;

    await this.usersRepository.update(user.id, { photoKey });
    const cleanupJobId = oldPhotoKey
      ? await this.queueCleanup(
          oldPhotoKey,
          StorageCleanupJobReason.PHOTO_REPLACED,
        )
      : undefined;

    return {
      value: await this.reloadProfile(user.id),
      events: [
        {
          event: oldPhotoKey ? 'photo_replaced' : 'photo_uploaded',
          targetUserId: user.id,
          cleanupJobId,
        },
      ],
    };
  }

  /**
   * `DELETE /users/{userId}/photo` after the rights checks (1.5 §1.3.5).
   * One transaction:
   *
   * 1. Lock the user: 404 if missing, 409 unless `active` / `blocked`.
   * 2. No photo: nothing to do. No `UPDATE`, so `updatedAt` stays as it was
   *    and a repeated DELETE is harmless.
   * 3. Otherwise set `photo_key = null` (TypeORM sets `updated_at`) and
   *    queue the old object as a `photo_cleared` cleanup job.
   *
   * Storage is not called here: the worker deletes the object after the
   * commit, so a storage outage can't bring the reference back.
   */
  clearPhoto(id: string): Promise<void> {
    return this.commitChange('photo_clear', id, () =>
      this.clearPhotoInTransaction(id),
    );
  }

  @Transactional()
  private async clearPhotoInTransaction(
    id: string,
  ): Promise<CommittedChange<void>> {
    if (!isUUID(id)) {
      throw new NotFoundException('User not found');
    }

    const user = await this.lockEditableUser(id);
    if (!user.photoKey) {
      return { value: undefined, events: [] };
    }

    await this.usersRepository.update(user.id, { photoKey: null });
    const cleanupJobId = await this.queueCleanup(
      user.photoKey,
      StorageCleanupJobReason.PHOTO_CLEARED,
    );
    return {
      value: undefined,
      events: [{ event: 'photo_cleared', targetUserId: user.id, cleanupJobId }],
    };
  }

  /**
   * Queues an object for the cleanup worker and returns the job id: the
   * audit line names the job, never the object key.
   */
  private async queueCleanup(
    objectKey: string,
    reason: StorageCleanupJobReason,
  ): Promise<string | undefined> {
    const inserted = await this.cleanupJobsRepository.insert({
      objectKey,
      reason,
    });
    return (inserted?.identifiers?.[0] as { id?: string } | undefined)?.id;
  }

  /**
   * The final step of a Self email change (1.5 §1.3.3, steps 8-9): set the
   * confirmed address, or report that another user already has it.
   * Must be called inside the caller's transaction, with the user locked.
   *
   * The unique index on `users.email` picks the winner of a race. A failed
   * statement aborts the whole Postgres transaction, so the `UPDATE` runs
   * under a savepoint: on a unique violation only the `UPDATE` is undone and
   * the caller can still commit (it consumes the challenge as
   * `email_conflict`). Plain SQL on purpose: `Propagation.NESTED` of
   * `typeorm-transactional` opens a new connection, not a savepoint.
   *
   * Returns the updated profile, or `null` on a conflict.
   */
  async changeEmailOrConflict(
    id: string,
    email: string,
  ): Promise<UserProfileSource | null> {
    await this.usersRepository.query(`SAVEPOINT ${EMAIL_CHANGE_SAVEPOINT}`);
    try {
      // TypeORM also sets `updated_at` (`@UpdateDateColumn`).
      await this.usersRepository.update(id, { email });
    } catch (error) {
      if (!isUniqueViolation(error)) {
        throw error;
      }
      await this.usersRepository.query(
        `ROLLBACK TO SAVEPOINT ${EMAIL_CHANGE_SAVEPOINT}`,
      );
      return null;
    }
    await this.usersRepository.query(
      `RELEASE SAVEPOINT ${EMAIL_CHANGE_SAVEPOINT}`,
    );

    const updated = await this.usersRepository.findOne({
      where: { id },
      select: PROFILE_COLUMNS,
    });
    if (!updated) {
      throw new Error('The locked user disappeared during the email change');
    }
    return this.toProfileSource(updated);
  }

  /**
   * Only the fields whose value differs from the stored one. Values are
   * already normalized by the DTO, so a plain comparison is enough: an
   * email equal to the current one is a no-op, not a change.
   */
  private changedFields(
    user: User,
    changes: UserProfileChanges,
  ): UserProfileChanges {
    const changed: UserProfileChanges = {};
    if (
      changes.displayName !== undefined &&
      changes.displayName !== user.displayName
    ) {
      changed.displayName = changes.displayName;
    }
    if (changes.email !== undefined && changes.email !== user.email) {
      changed.email = changes.email;
    }
    if (changes.status !== undefined && changes.status !== user.status) {
      changed.status = changes.status;
    }
    return changed;
  }

  /**
   * Locks the user row for a profile or photo change: 404 if missing, 409
   * unless `active` / `blocked`. Must run inside a transaction.
   */
  private async lockEditableUser(id: string): Promise<User> {
    const user = await this.findByIdForUpdate(id);
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (!EDITABLE_STATUSES.includes(user.status)) {
      throw new UserNotEditableError();
    }
    return user;
  }

  /** Re-reads the profile after an update, for the `updatedAt` the DB set. */
  private async reloadProfile(id: string): Promise<UserProfileSource> {
    const updated = await this.usersRepository.findOne({
      where: { id },
      select: PROFILE_COLUMNS,
    });
    if (!updated) {
      throw new Error('The locked user disappeared during the update');
    }
    // A loaded entity still has every key (`passwordHash: undefined`).
    return this.toProfileSource(updated);
  }

  /** The profile columns of a loaded user; drops `passwordHash`. */
  private toProfileSource(user: User): UserProfileSource {
    return {
      id: user.id,
      email: user.email,
      displayName: user.displayName,
      photoKey: user.photoKey,
      status: user.status,
      createdAt: user.createdAt,
      updatedAt: user.updatedAt,
    };
  }

  /** At most one row: the partial unique index allows one unconsumed. */
  /**
   * The user stopped being `active` (blocked, or a deletion was accepted):
   * consume their open login and email-change challenges as `user_inactive`,
   * so neither can be finished. Must run in the transaction that changes
   * the status, with the user row locked.
   *
   * The deletion challenge is left to the caller, because the reason differs:
   * `user_inactive` for a block, `job_exists` for an accepted deletion.
   */
  async consumeChallengesOfInactiveUser(userId: string): Promise<void> {
    await this.consumeLoginChallenges(userId);
    await this.consumeEmailChallenges(
      userId,
      EmailChangeChallengeConsumedReason.USER_INACTIVE,
    );
  }

  private async consumeEmailChallenges(
    userId: string,
    reason: EmailChangeChallengeConsumedReason,
  ): Promise<void> {
    await this.emailChallengesRepository.update(
      { userId, consumedAt: IsNull() },
      { consumedAt: new Date(), consumedReason: reason },
    );
  }

  private async consumeLoginChallenges(userId: string): Promise<void> {
    await this.loginChallengesRepository.update(
      { userId, consumedAt: IsNull() },
      {
        consumedAt: new Date(),
        consumedReason: LoginChallengeConsumedReason.USER_INACTIVE,
      },
    );
  }

  /**
   * Runs a write transaction of a changing route, then logs what it did.
   *
   * - An `HttpException` is a decided answer (404, 409, the RBAC 503) and
   *   passes through.
   * - Anything else means the transaction didn't commit (the database is
   *   down, the connection dropped): nothing changed, so 503
   *   `service_unavailable` (reason `database` in the audit line), not a
   *   500 that looks like a bug.
   * - The change events are logged only here, after the commit: a
   *   rolled-back change is never logged as done.
   *
   * Outside the `@Transactional()` method on purpose: when the database is
   * down, even opening the transaction fails, before the method body runs;
   * and inside it the commit hasn't happened yet.
   */
  private async commitChange<T>(
    operation: UsersWriteOperation,
    userId: string,
    write: () => Promise<CommittedChange<T>>,
  ): Promise<T> {
    let committed: CommittedChange<T>;
    try {
      committed = await write();
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      // Error name only: the message may contain the query and its values.
      this.logger.error(
        `User write failed, operation=${operation}, userId=${userId}, ` +
          `reason=database: ${(error as Error).name}`,
      );
      throw new UsersWriteUnavailableError(
        'database',
        'User data is temporarily unavailable',
      );
    }

    committed.events.forEach((event) => this.audit.change(event));
    return committed.value;
  }

  /**
   * A read by id for the 1.4 routes, after the rights checks:
   * - an id that is not a UUID cannot exist (`users.id` is `uuid`), so it is
   *   `null` (404) without a query; sent to Postgres, the failed cast would
   *   be an error and look like an outage;
   * - any query error is the database's fault, not the client's: 503.
   */
  private async readById<K extends keyof User>(
    id: string,
    operation: 'profile' | 'photo' | 'lookup',
    select: Record<K, true>,
  ): Promise<Pick<User, K> | null> {
    if (!isUUID(id)) {
      return null;
    }

    try {
      return await this.usersRepository.findOne({ where: { id }, select });
    } catch (error) {
      // Error name only: the message may contain the query and its values.
      this.logger.error(
        `User ${operation} read failed, reason=database: ${(error as Error).name}`,
      );
      throw new UsersReadUnavailableError(
        'database',
        'User data is temporarily unavailable',
      );
    }
  }
}
