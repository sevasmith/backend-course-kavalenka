import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';
import { TypeOrmModule } from '@nestjs/typeorm';

import { Role } from '@/modules/rbac/role.entity';
import { TransformationHistoryCursorKeys } from './history/transformation-history-cursor-keys';
import { TransformationHistoryCursorKeysHealthIndicator } from './history/transformation-history-cursor-keys.health';
import { TransformationsUserRoleHealthIndicator } from './transformations-user-role.health';

/**
 * The readiness check of the transformations module (2.0). A module of its
 * own, like `UserListCursorKeysModule`, so the health check doesn't import
 * the whole transformation core. It also holds the history cursor keys
 * (2.3), which the readiness check reads.
 */
@Module({
  // `TerminusModule` provides `HealthIndicatorService`.
  imports: [TerminusModule, TypeOrmModule.forFeature([Role])],
  providers: [
    TransformationsUserRoleHealthIndicator,
    TransformationHistoryCursorKeys,
    TransformationHistoryCursorKeysHealthIndicator,
  ],
  exports: [
    TransformationsUserRoleHealthIndicator,
    // The history (2.3) signs its cursor with these keys.
    TransformationHistoryCursorKeys,
    TransformationHistoryCursorKeysHealthIndicator,
  ],
})
export class TransformationsReadinessModule {}
