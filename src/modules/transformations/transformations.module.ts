import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ErasureModule } from '@/core/erasure/erasure.module';
import { StorageModule } from '@/core/storage/storage.module';

import { TransformationAuditLogger } from './transformation-audit.logger';
import { Transformation } from './transformation.entity';
import { TransformationRemover } from './transformation-remover';
import { TransformationRunner } from './transformation-runner';
import { TransformationPendingArea } from './transformation-pending-area';
import { TransformationSaveWorker } from './transformation-save.worker';
import { TransformationSavedFileRetentionWorker } from './transformation-saved-file-retention.worker';
import { TransformationService } from './transformation.service';
import { TransformationStorageAuditLogger } from './transformation-storage-audit.logger';
import { TransformationTempArea } from './transformation-temp-area';
import { TransformationsEraser } from './transformations.eraser';
import { TransformerRegistry } from './transformer.registry';

/**
 * The transformation core (2.0). The text (2.1) and image (2.2) modules
 * import it and register their transformers in the shared registry. Nest
 * creates one instance of a module, so all importers share the registry.
 *
 * `TransformationSaveWorker` (2.4) writes saved results to storage on a
 * timer, `TransformationSavedFileRetentionWorker` (2.4) deletes them after
 * their deadline; `ScheduleModule.forRoot()` in `AppModule` gives their
 * `SchedulerRegistry`.
 */
@Module({
  imports: [
    TypeOrmModule.forFeature([Transformation]),
    ErasureModule,
    StorageModule,
  ],
  providers: [
    TransformerRegistry,
    TransformationTempArea,
    TransformationPendingArea,
    TransformationRunner,
    TransformationAuditLogger,
    TransformationStorageAuditLogger,
    TransformationService,
    TransformationRemover,
    TransformationsEraser,
    TransformationSaveWorker,
    TransformationSavedFileRetentionWorker,
  ],
  exports: [
    TransformerRegistry,
    TransformationService,
    TransformationRemover,
    TransformationStorageAuditLogger,
  ],
})
export class TransformationsModule {}
