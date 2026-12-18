import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ThrottlerModule } from '@/core/throttler/throttler.module';
import { UsersModule } from '@/modules/users/users.module';
import { Transformation } from '../transformation.entity';
import { TransformationsModule } from '../transformations.module';
import { TransformationsReadinessModule } from '../transformations-readiness.module';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import { TransformationHistoryCursorCodec } from './transformation-history-cursor';
import { TransformationHistoryRetentionWorker } from './transformation-history-retention.worker';
import { TransformationHistoryController } from './transformation-history.controller';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * Viewing the transformation history (2.3).
 *
 * - `TransformationsModule` gives the shared `TransformerRegistry`: the
 *   query pipe checks `sourceFormat` / `targetFormat` against it.
 * - `TransformationsReadinessModule` gives the cursor key ring. It is the
 *   same instance the readiness check reads, so "ready" means the keys
 *   this module signs with are ready.
 * - `UsersModule` gives `UsersService`: the admin route looks up its
 *   target user (404).
 * - `ThrottlerModule` gives the shared counter storage for the history
 *   rate limit.
 * - `TransformationHistoryRetentionWorker` deletes old history on a timer;
 *   `ScheduleModule.forRoot()` in `AppModule` gives its `SchedulerRegistry`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Transformation]),
    TransformationsModule,
    TransformationsReadinessModule,
    UsersModule,
    ThrottlerModule,
  ],
  controllers: [
    TransformationHistoryController,
    AdminTransformationHistoryController,
  ],
  providers: [
    TransformationHistoryCursorCodec,
    TransformationHistoryService,
    TransformationHistoryRetentionWorker,
  ],
})
export class TransformationHistoryModule {}
