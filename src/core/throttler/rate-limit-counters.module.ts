import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { PostgresThrottlerStorage } from './postgres-throttler.storage';
import { RateLimitCleanupWorker } from './rate-limit-cleanup.worker';
import { RateLimitCounter } from './rate-limit-counter.entity';
import { RateLimitDatabase } from './rate-limit-database';
import { RateLimitKeyHasher } from './rate-limit-key-hasher';

/**
 * The rate-limit counters shared by all instances. A module of its own, so
 * both `ThrottlerModule` and `AuthModule` (failed logins) use one connection
 * pool.
 */
@Module({
  imports: [TypeOrmModule.forFeature([RateLimitCounter])],
  providers: [
    RateLimitDatabase,
    RateLimitKeyHasher,
    PostgresThrottlerStorage,
    RateLimitCleanupWorker,
  ],
  exports: [RateLimitDatabase, RateLimitKeyHasher, PostgresThrottlerStorage],
})
export class RateLimitCountersModule {}
