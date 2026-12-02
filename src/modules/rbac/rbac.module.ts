import { Module } from '@nestjs/common';
import { DiscoveryModule } from '@nestjs/core';
import { TerminusModule } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';

import { User } from '@/modules/users/user.entity';
import { Grant } from './grant.entity';
import { GrantAction } from './grant-action.entity';
import { Permission } from './permission.entity';
import { PermissionAction } from './permission-action.entity';
import { RbacAdminAuditInterceptor } from './rbac-admin-audit.interceptor';
import { RbacAuditLogger } from './rbac-audit.logger';
import { RbacGrantsController } from './rbac-grants.controller';
import { RbacGrantsService } from './rbac-grants.service';
import { RbacDefaultRoleService } from './rbac-default-role.service';
import { RbacAuthorizationService } from './rbac-authorization.service';
import { RbacOwnershipService } from './rbac-ownership.service';
import { RbacPolicyChangeService } from './rbac-policy-change.service';
import { RbacPolicyHealthIndicator } from './rbac-policy.health';
import { RbacBootstrapService } from './rbac-bootstrap.service';
import { RbacPolicySnapshotService } from './rbac-policy-snapshot.service';
import { RbacPolicyState } from './rbac-policy-state.entity';
import { RbacPermissionsController } from './rbac-permissions.controller';
import { RbacPermissionsService } from './rbac-permissions.service';
import { RbacRolesController } from './rbac-roles.controller';
import { RbacRolesService } from './rbac-roles.service';
import { RbacUserRolesController } from './rbac-user-roles.controller';
import { RbacUserRolesService } from './rbac-user-roles.service';
import { RbacRouteScanner } from './rbac-route-scanner';
import { RbacGuard } from './rbac.guard';
import { Role } from './role.entity';
import { UserRole } from './user-role.entity';

@Module({
  imports: [
    // Lets the route scanner list every controller at startup.
    DiscoveryModule,
    // Provides `HealthIndicatorService` for the readiness indicator.
    TerminusModule,
    TypeOrmModule.forFeature([
      Role,
      Permission,
      PermissionAction,
      Grant,
      GrantAction,
      UserRole,
      RbacPolicyState,
      // Read-only here: the bootstrap and user-role assignment check that
      // the user exists.
      User,
    ]),
  ],
  controllers: [
    RbacRolesController,
    RbacPermissionsController,
    RbacGrantsController,
    RbacUserRolesController,
  ],
  providers: [
    RbacBootstrapService,
    RbacPolicySnapshotService,
    RbacPolicyHealthIndicator,
    RbacAuthorizationService,
    RbacOwnershipService,
    RbacPolicyChangeService,
    RbacAuditLogger,
    RbacAdminAuditInterceptor,
    RbacRolesService,
    RbacPermissionsService,
    RbacGrantsService,
    RbacUserRolesService,
    RbacDefaultRoleService,
    RbacRouteScanner,
    RbacGuard,
  ],
  exports: [
    // The central guard: registered globally in `AppModule`, after the
    // access check.
    RbacGuard,
    RbacPolicySnapshotService,
    RbacPolicyHealthIndicator,
    RbacAuthorizationService,
    // Handlers check "own data or `*_any`" after the base RBAC pair.
    RbacOwnershipService,
    // Registration assigns the `user` role on activation.
    RbacDefaultRoleService,
    // Blocking a user takes the shared RBAC lock and checks the invariant.
    RbacPolicyChangeService,
  ],
})
export class RbacModule {}
