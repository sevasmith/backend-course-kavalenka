import { ConflictException, Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { User } from '@/modules/users/user.entity';
import { UserStatus } from '@/modules/users/user.types';
import { isAllowed } from './rbac-authorization.service';
import {
  buildPolicySnapshot,
  RbacPolicySnapshot,
} from './rbac-policy-snapshot';
import { RbacPolicySnapshotService } from './rbac-policy-snapshot.service';
import { RbacPolicyState } from './rbac-policy-state.entity';

const POLICY_STATE_ID = 1;

/** The right to manage RBAC. At least one user must always keep it. */
export const RBAC_MANAGE = { permission: 'rbac', action: 'manage' } as const;

/**
 * The change would leave no active user with `rbac@manage`. The whole
 * transaction is rolled back; the API answers 409 `conflict`. Only admins
 * with `rbac@manage` get here, so the message reveals nothing new.
 */
export class RbacManageInvariantError extends ConflictException {
  constructor() {
    super('The change would leave no active user with rbac@manage');
  }
}

export interface RbacPolicyChangeResult<T> {
  /** What the change callback returned (e.g. the created role). */
  result: T;
  /** The new `rbac_policy_state.version`, for responses and audit logs. */
  version: number;
}

/**
 * The users who may do `rbac@manage` in this snapshot, whatever their
 * account status (the snapshot doesn't know it).
 */
export function findRbacManagerIds(snapshot: RbacPolicySnapshot): string[] {
  return [...snapshot.userRoles.keys()].filter((userId) =>
    isAllowed(snapshot, userId, RBAC_MANAGE.permission, RBAC_MANAGE.action),
  );
}

/**
 * The single way to change the RBAC policy (roles, permissions, grants,
 * user roles). Every admin endpoint passes its writes to `apply`.
 */
@Injectable()
export class RbacPolicyChangeService {
  constructor(
    private readonly snapshotService: RbacPolicySnapshotService,
    @InjectRepository(RbacPolicyState)
    private readonly policyStateRepository: Repository<RbacPolicyState>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
  ) {}

  /**
   * Runs `change` and `version + 1` in one transaction:
   *
   * 1. Locks the `rbac_policy_state` row (`SELECT ... FOR UPDATE`). Admin
   *    changes run one at a time, so two admins can't each remove the other
   *    and both pass the check below.
   * 2. Runs `change`. It must write through the injected repositories, so
   *    its queries join this transaction.
   * 3. Reads the resulting policy (uncommitted rows included) and builds a
   *    snapshot: an invalid graph throws, and so does a policy where no
   *    `active` user holds `rbac@manage`. A blocked or deleted admin can't
   *    log in, so they don't count.
   * 4. Increments the version, so every instance reloads its snapshot.
   *
   * Any throw rolls back both the change and the version.
   */
  @Transactional()
  async apply<T>(change: () => Promise<T>): Promise<RbacPolicyChangeResult<T>> {
    const state = await this.lockState();

    const result = await change();

    const snapshot = buildPolicySnapshot(
      await this.snapshotService.readPolicyRows(),
    );
    if (!(await this.hasActiveRbacManager(snapshot))) {
      throw new RbacManageInvariantError();
    }

    return { result, version: await this.bumpVersion(state) };
  }

  /**
   * Like `apply`, but without reading the policy and the `rbac@manage`
   * check. Only for changes that **add** rights and never remove any, such
   * as giving a newly active user the `user` role.
   *
   * The invariant protects admin operations (`task.md`). Adding a role can't
   * break it, so checking it here would only make an unrelated flow fail:
   * e.g. every registration would get a 500 while the only admin is still
   * `pending` or is blocked.
   *
   * Still locks the state row and bumps the version, so every instance
   * reloads its snapshot and sees the new rights.
   */
  @Transactional()
  async applyAddition<T>(
    change: () => Promise<T>,
  ): Promise<RbacPolicyChangeResult<T>> {
    const state = await this.lockState();
    const result = await change();
    return { result, version: await this.bumpVersion(state) };
  }

  /**
   * Takes the shared RBAC lock (the state row, `FOR UPDATE`) for a change
   * outside the policy tables that can still remove an `rbac@manage` holder,
   * such as blocking a user (theory 1.5 §1.3.1, step 6).
   *
   * Every policy change takes the same lock in `apply`, so blocking and
   * grant changes run one at a time and can't each remove "the other"
   * admin. Doesn't bump the version: the snapshot doesn't store statuses, so
   * blocking doesn't change it.
   *
   * Must be called inside the caller's transaction, before any user row is
   * locked (the lock order is: policy state, then user). Outside a
   * transaction TypeORM throws instead of taking a lock that would be
   * released at once.
   */
  async lockPolicy(): Promise<void> {
    await this.lockState();
  }

  /**
   * `version + 1` for a change to `user_roles` made outside `apply`, such as
   * a deletion removing all roles of the user it accepts (1.6 §1.3.2,
   * step 11). Every instance then reloads its snapshot without that user.
   *
   * Must be called inside the caller's transaction after `lockPolicy()`;
   * locking the state row again here is a no-op in the same transaction.
   * Returns the new version.
   */
  async bumpVersionLocked(): Promise<number> {
    return this.bumpVersion(await this.lockState());
  }

  /**
   * 409 if `userId` holds `rbac@manage` and no **other** `active` user does,
   * so making `userId` inactive would leave nobody to manage RBAC. A user
   * without `rbac@manage` always passes.
   *
   * Reads the policy from the database, not the cached snapshot: under
   * `lockPolicy()` nobody can change it, and the cache may be behind.
   */
  async assertOtherActiveRbacManager(userId: string): Promise<void> {
    const snapshot = buildPolicySnapshot(
      await this.snapshotService.readPolicyRows(),
    );
    const managerIds = findRbacManagerIds(snapshot);
    if (!managerIds.includes(userId)) {
      return;
    }

    const otherIds = managerIds.filter((id) => id !== userId);
    const hasOther =
      otherIds.length > 0 &&
      (await this.usersRepository.existsBy({
        id: In(otherIds),
        status: UserStatus.ACTIVE,
      }));
    if (!hasOther) {
      throw new RbacManageInvariantError();
    }
  }

  /** `SELECT ... FOR UPDATE` on the single state row. */
  private async lockState(): Promise<RbacPolicyState> {
    const state = await this.policyStateRepository.findOne({
      where: { id: POLICY_STATE_ID },
      lock: { mode: 'pessimistic_write' },
    });
    if (!state) {
      throw new Error('rbac_policy_state row is missing, run the migrations');
    }
    return state;
  }

  private async bumpVersion(state: RbacPolicyState): Promise<number> {
    const version = state.version + 1;
    await this.policyStateRepository.update(POLICY_STATE_ID, { version });
    return version;
  }

  private async hasActiveRbacManager(
    snapshot: RbacPolicySnapshot,
  ): Promise<boolean> {
    const managerIds = findRbacManagerIds(snapshot);
    if (managerIds.length === 0) {
      return false;
    }
    return this.usersRepository.existsBy({
      id: In(managerIds),
      status: UserStatus.ACTIVE,
    });
  }
}
