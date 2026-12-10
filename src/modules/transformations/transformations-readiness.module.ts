import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Role } from '@/modules/rbac/role.entity';
import { TransformationsUserRoleHealthIndicator } from './transformations-user-role.health';

/**
 * The readiness check of the transformations module (2.0). A module of its
 * own, like `UserListCursorKeysModule`, so the health check doesn't import
 * the whole transformation core.
 */
@Module({
  // `TerminusModule` provides `HealthIndicatorService`.
  imports: [TerminusModule, TypeOrmModule.forFeature([Role])],
  providers: [TransformationsUserRoleHealthIndicator],
  exports: [TransformationsUserRoleHealthIndicator],
})
export class TransformationsReadinessModule {}
