import { Injectable } from '@nestjs/common';
import { HealthCheckService, HealthCheckResult } from '@nestjs/terminus';

import { UserDataErasersHealthIndicator } from '@/core/erasure/user-data-erasers.health';
import { RbacPolicyHealthIndicator } from '@/modules/rbac/rbac-policy.health';
import { TransformationHistoryCursorKeysHealthIndicator } from '@/modules/transformations/history/transformation-history-cursor-keys.health';
import { TransformationsUserRoleHealthIndicator } from '@/modules/transformations/transformations-user-role.health';
import { UserListCursorKeysHealthIndicator } from '@/modules/users/user-list-cursor-keys.health';

@Injectable()
export class HealthService {
  constructor(
    private readonly healthCheckService: HealthCheckService,
    private readonly rbacPolicy: RbacPolicyHealthIndicator,
    private readonly erasers: UserDataErasersHealthIndicator,
    private readonly userListCursorKeys: UserListCursorKeysHealthIndicator,
    private readonly transformationsUserRole: TransformationsUserRoleHealthIndicator,
    private readonly transformationHistoryCursorKeys: TransformationHistoryCursorKeysHealthIndicator,
  ) {}

  getEmptyResponse(): HealthCheckResult {
    return {
      status: 'ok',
      details: {},
    };
  }

  checkHealth() {
    return this.healthCheckService.check([
      // Not ready until the RBAC policy snapshot is loaded (503 otherwise).
      () => this.rbacPolicy.isHealthy(),
      // Not ready while a module with user data has no eraser (1.6).
      () => this.erasers.isHealthy(),
      // Not ready while the user-list cursor can't be signed (1.7).
      () => this.userListCursorKeys.isHealthy(),
      // Not ready while the `user` role doesn't exist (2.0).
      () => this.transformationsUserRole.isHealthy(),
      // Not ready while the history cursor can't be signed (2.3).
      () => this.transformationHistoryCursorKeys.isHealthy(),
    ]);
  }
}
