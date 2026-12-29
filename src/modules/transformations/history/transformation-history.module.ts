import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageModule } from '@/core/storage/storage.module';
import { ThrottlerModule } from '@/core/throttler/throttler.module';
import { UsersModule } from '@/modules/users/users.module';
import { Transformation } from '../transformation.entity';
import { TransformationsModule } from '../transformations.module';
import { TransformationsReadinessModule } from '../transformations-readiness.module';
import { AdminTransformationDownloadController } from './admin-transformation-download.controller';
import { AdminTransformationHistoryController } from './admin-transformation-history.controller';
import { TransformationDownloadController } from './transformation-download.controller';
import { TransformationDownloadService } from './transformation-download.service';
import { TransformationHistoryAuditLogger } from './transformation-history-audit';
import { TransformationHistoryCursorCodec } from './transformation-history-cursor';
import { TransformationHistoryRetentionWorker } from './transformation-history-retention.worker';
import { TransformationHistoryController } from './transformation-history.controller';
import { TransformationHistoryService } from './transformation-history.service';

/**
 * Viewing the transformation history (2.3) and downloading saved results
 * (2.4).
 *
 * - `TransformationsModule` gives the shared `TransformerRegistry`: the
 *   query pipe checks `sourceFormat` / `targetFormat` against it. It also
 *   gives the `TransformationRemover` of the retention worker and the
 *   `TransformationStorageAuditLogger` of the download routes.
 * - `TransformationsReadinessModule` gives the cursor key ring. It is the
 *   same instance the readiness check reads, so "ready" means the keys
 *   this module signs with are ready.
 * - `UsersModule` gives `UsersService`: the admin routes look up their
 *   target user (404).
 * - `StorageModule` gives the `StorageAdapter`: `TransformationDownloadService`
 *   reads saved results (2.4) from it.
 * - `ThrottlerModule` gives the shared counter storage for the history
 *   rate limit.
 * - `TransformationHistoryAuditLogger`: one audit line per request, used
 *   by the audit interceptor and the throttle guard (429).
 * - `TransformationHistoryRetentionWorker` deletes old history on a timer;
 *   `ScheduleModule.forRoot()` in `AppModule` gives its `SchedulerRegistry`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Transformation]),
    TransformationsModule,
    TransformationsReadinessModule,
    UsersModule,
    StorageModule,
    ThrottlerModule,
  ],
  controllers: [
    TransformationHistoryController,
    AdminTransformationHistoryController,
    TransformationDownloadController,
    AdminTransformationDownloadController,
  ],
  providers: [
    TransformationDownloadService,
    TransformationHistoryAuditLogger,
    TransformationHistoryCursorCodec,
    TransformationHistoryService,
    TransformationHistoryRetentionWorker,
  ],
})
export class TransformationHistoryModule {}
