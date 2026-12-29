import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { StorageCleanupJob } from './storage-cleanup-job.entity';
import { StorageCleanupWorker } from './storage-cleanup.worker';
import { StorageModule } from './storage.module';

/**
 * The background deletion of old storage objects (1.5). Separate from
 * `StorageModule`, which only provides the adapter: modules that read or
 * write files should not start a worker by importing it.
 *
 * Needs `ScheduleModule.forRoot()` in the root module to run the interval.
 */
@Module({
  imports: [TypeOrmModule.forFeature([StorageCleanupJob]), StorageModule],
  providers: [StorageCleanupWorker],
})
export class StorageCleanupModule {}
