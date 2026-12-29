import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { HealthController } from './health.controller';
import { HealthService } from './health.service';
import { ErasureModule } from '@/core/erasure/erasure.module';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { TransformationsReadinessModule } from '@/modules/transformations/transformations-readiness.module';
import { UserListCursorKeysModule } from '@/modules/users/user-list-cursor-keys.module';

@Module({
  imports: [
    TerminusModule,
    RbacModule,
    ErasureModule,
    UserListCursorKeysModule,
    TransformationsReadinessModule,
  ],
  controllers: [HealthController],
  providers: [HealthService],
})
export class HealthModule {}
