import { Injectable, Logger } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { RateLimitCounter } from './rate-limit-counter.entity';

/** How often old counters are deleted. */
export const RATE_LIMIT_CLEANUP_INTERVAL_MS = 60 * 1000;

/** Rows deleted by one statement, so none runs or holds locks for long. */
export const RATE_LIMIT_CLEANUP_BATCH_SIZE = 1000;

/** Batches in one run; what is left waits for the next one. */
export const RATE_LIMIT_CLEANUP_MAX_BATCHES = 100;

/**
 * Deletes rate-limit counters that no longer limit anything: the window has
 * ended, no hit counts any more and there is no block. A missing row means
 * the same as such a row, so deleting it changes no answer.
 *
 * `FOR UPDATE` checks the row again after locking it, so a counter that a
 * request has just used is kept. `SKIP LOCKED`: a counter in use, or one
 * that another instance is deleting, is not waited for.
 */
@Injectable()
export class RateLimitCleanupWorker {
  private readonly logger = new Logger(RateLimitCleanupWorker.name);

  /** Stops a slow run from overlapping the next tick in this instance. */
  private running = false;

  constructor(
    @InjectRepository(RateLimitCounter)
    private readonly countersRepository: Repository<RateLimitCounter>,
  ) {}

  /** The scheduler entry point. Never throws; the next tick tries again. */
  @Interval(RATE_LIMIT_CLEANUP_INTERVAL_MS)
  async tick(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      await this.runOnce();
    } catch (error) {
      // Usually the database is down. Only the error class: a driver
      // message may contain the SQL.
      this.logger.error(
        `Rate limit cleanup failed, error=${error instanceof Error ? error.name : 'unknown'}`,
      );
    } finally {
      this.running = false;
    }
  }

  /** One run: batches until one comes back short. Returns the row count. */
  async runOnce(): Promise<number> {
    let total = 0;
    for (let i = 0; i < RATE_LIMIT_CLEANUP_MAX_BATCHES; i++) {
      const deleted = await this.deleteBatch();
      total += deleted;
      if (deleted < RATE_LIMIT_CLEANUP_BATCH_SIZE) break;
    }
    return total;
  }

  private async deleteBatch(): Promise<number> {
    // TypeORM returns `[rows, affectedCount]` for a raw `DELETE`.
    const [, deleted] = await this.countersRepository.query<
      [unknown[], number]
    >(
      `WITH old AS MATERIALIZED (
         SELECT key FROM rate_limit_counters
         WHERE window_end <= now()
           AND (blocked_until IS NULL OR blocked_until <= now())
           AND NOT EXISTS (
             SELECT 1 FROM unnest(hits) AS hit WHERE hit > now()
           )
         LIMIT $1
         FOR UPDATE SKIP LOCKED
       )
       DELETE FROM rate_limit_counters AS counter
       USING old WHERE counter.key = old.key`,
      [RATE_LIMIT_CLEANUP_BATCH_SIZE],
    );
    return deleted;
  }
}
