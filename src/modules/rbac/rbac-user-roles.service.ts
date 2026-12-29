import {
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';

import { User } from '@/modules/users/user.entity';
import { UserStatus } from '@/modules/users/user.types';
import {
  toUserRolesResponse,
  UserRolesBodyDto,
  UserRolesResponse,
} from './dto/user-roles.dto';
import { RbacAuditLogger } from './rbac-audit.logger';
import { RbacPolicyChangeService } from './rbac-policy-change.service';
import { Role } from './role.entity';
import { UserRole } from './user-role.entity';

/**
 * `deleting` and `deleted` users are on their way out: the deletion already
 * removed their roles, so giving them new ones would bring rights back.
 */
const STATUSES_WITHOUT_ROLES: readonly UserStatus[] = [
  UserStatus.DELETING,
  UserStatus.DELETED,
];

/** The target is `deleting` or `deleted`: 409 `conflict`. */
export class UserRolesNotAssignableError extends ConflictException {
  constructor() {
    super('Roles cannot be assigned to the user in the current status');
  }
}

/**
 * Reads and replaces a user's roles (`/admin/rbac/users/{userId}/roles`).
 *
 * The replacement goes through `RbacPolicyChangeService.apply`: one
 * transaction with `version + 1`, and the `rbac@manage` check runs on the
 * result, so taking `admin` away from the last admin is rolled back.
 */
@Injectable()
export class RbacUserRolesService {
  constructor(
    private readonly policyChange: RbacPolicyChangeService,
    private readonly audit: RbacAuditLogger,
    @InjectRepository(UserRole)
    private readonly userRolesRepository: Repository<UserRole>,
    @InjectRepository(Role)
    private readonly rolesRepository: Repository<Role>,
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
  ) {}

  async get(userId: string): Promise<UserRolesResponse> {
    await this.assertUserExists(userId);
    const rows = await this.userRolesRepository.findBy({ userId });
    return toUserRolesResponse(
      userId,
      rows.map((row) => row.roleId),
    );
  }

  /**
   * Full replacement: the old links are deleted, the new ones inserted.
   *
   * The target's status is read inside `apply`, under the shared RBAC lock:
   * a deletion takes the same lock before it sets `deleting` and removes the
   * roles, so it can't slip in between this check and the insert.
   *
   * @throws 404 if the user or any of the roles doesn't exist.
   * @throws 409 if the user is `deleting` or `deleted`, or if no active user
   *   would keep `rbac@manage`.
   */
  async replace(
    actorUserId: string,
    userId: string,
    dto: UserRolesBodyDto,
  ): Promise<UserRolesResponse> {
    const { version } = await this.policyChange.apply(async () => {
      await this.assertUserAcceptsRoles(userId);
      await this.assertRolesExist(dto.roleIds);

      await this.userRolesRepository.delete({ userId });
      if (dto.roleIds.length > 0) {
        await this.userRolesRepository.insert(
          dto.roleIds.map((roleId) => ({ userId, roleId })),
        );
      }
    });
    // The role ids are not logged: the entity is the user's role set.
    this.audit.adminChange({
      actorUserId,
      operation: 'replace',
      entityType: 'user_roles',
      entityId: userId,
      policyVersion: version,
    });
    return toUserRolesResponse(userId, dto.roleIds);
  }

  private async assertUserExists(userId: string): Promise<void> {
    if (!(await this.usersRepository.existsBy({ id: userId }))) {
      throw new NotFoundException('User not found');
    }
  }

  /**
   * 404 if missing, 409 if `deleting` / `deleted`. Runs inside `apply`, so
   * the query joins its transaction. `FOR SHARE` on the user row (taken after
   * the policy state lock, the common order) keeps the status from changing
   * until the commit, even by a writer that doesn't take the RBAC lock.
   */
  private async assertUserAcceptsRoles(userId: string): Promise<void> {
    const user = await this.usersRepository.findOne({
      where: { id: userId },
      select: { id: true, status: true },
      lock: { mode: 'pessimistic_read' },
    });
    if (!user) {
      throw new NotFoundException('User not found');
    }
    if (STATUSES_WITHOUT_ROLES.includes(user.status)) {
      throw new UserRolesNotAssignableError();
    }
  }

  /** The DTO already rejected repeats, so a lower count means a missing role. */
  private async assertRolesExist(roleIds: readonly string[]): Promise<void> {
    if (roleIds.length === 0) {
      return;
    }
    const found = await this.rolesRepository.countBy({ id: In(roleIds) });
    if (found !== roleIds.length) {
      throw new NotFoundException('Role not found');
    }
  }
}
