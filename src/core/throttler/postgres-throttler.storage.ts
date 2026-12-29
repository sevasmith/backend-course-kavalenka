import { Injectable, Logger, OnApplicationShutdown } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';

import { dbErrorName } from '@/core/database/pg-errors';

import { RateLimitDatabase } from './rate-limit-database';
import { RateLimitKeyHasher } from './rate-limit-key-hasher';

/** What `increment` returns; the library doesn't export the type. */
type ThrottlerStorageRecord = Awaited<
  ReturnType<ThrottlerStorage['increment']>
>;

/** After a database error, how long to count in memory before a new try. */
export const DATABASE_RETRY_AFTER_MS = 5000;

/**
 * Counts one hit. $1 key, $2 window (ms), $3 limit, $4 block (ms).
 *
 * One statement: a parallel hit on the same key waits for the row and then
 * sees this one, so none is lost. The rules are the ones of the library's
 * in-memory storage:
 * - each hit counts for one window from its own time;
 * - the hit that goes over the limit starts the block;
 * - hits during a block are not counted and don't make it longer;
 * - the first hit after a block starts again from 1.
 */
const INCREMENT_SQL = `
  INSERT INTO rate_limit_counters AS counter
    (key, hits, window_end, blocked_until)
  VALUES (
    $1,
    ARRAY[now() + make_interval(secs => $2::float8 / 1000)],
    now() + make_interval(secs => $2::float8 / 1000),
    CASE WHEN $3::int < 1
      THEN now() + make_interval(secs => $4::float8 / 1000) END
  )
  ON CONFLICT (key) DO UPDATE SET (hits, window_end, blocked_until) = (
    SELECT
      next.hits,
      CASE WHEN counter.window_end > now()
        THEN counter.window_end ELSE EXCLUDED.window_end END,
      CASE
        WHEN counter.blocked_until > now() THEN counter.blocked_until
        WHEN counter.blocked_until IS NULL AND cardinality(next.hits) > $3::int
          THEN now() + make_interval(secs => $4::float8 / 1000)
      END
    FROM (
      SELECT CASE
        WHEN counter.blocked_until <= now() THEN EXCLUDED.hits
        WHEN counter.blocked_until > now() THEN live.hits
        ELSE live.hits || EXCLUDED.hits
      END AS hits
      FROM (
        SELECT ARRAY(
          SELECT hit FROM unnest(counter.hits) AS hit WHERE hit > now()
        ) AS hits
      ) AS live
    ) AS next
  )
  RETURNING
    cardinality(hits) AS "totalHits",
    ceil(extract(epoch FROM window_end - now()))::int AS "timeToExpire",
    coalesce(blocked_until > now(), false) AS "isBlocked",
    coalesce(
      greatest(ceil(extract(epoch FROM blocked_until - now())), 0), 0
    )::int AS "timeToBlockExpire"`;

/**
 * The counters of every throttler guard and email limit, in PostgreSQL, so
 * all instances of the API share one limit.
 *
 * When the database fails, this instance counts in its own memory: a limit
 * per instance is better than none, and better than a 500 (`/health` must
 * still be able to answer 503). The database is tried again every
 * `DATABASE_RETRY_AFTER_MS` with a single request, so an outage costs the
 * other requests no waiting and writes one log line, not one per request.
 */
@Injectable()
export class PostgresThrottlerStorage
  implements ThrottlerStorage, OnApplicationShutdown
{
  private readonly logger = new Logger(PostgresThrottlerStorage.name);

  /** The library's storage; exists only while the database fails. */
  private memory: ThrottlerStorageService | null = null;
  /** While counting in memory: when to try the database again (ms). */
  private retryAt = 0;

  constructor(
    private readonly database: RateLimitDatabase,
    private readonly keys: RateLimitKeyHasher,
  ) {}

  /** `ttl` and `blockDuration` are in ms, the returned times in seconds. */
  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    const hash = this.keys.hash(throttlerName, key);

    const isRetry = this.memory !== null;
    if (!isRetry || Date.now() >= this.retryAt) {
      // Moved before the query: requests that come meanwhile don't wait too.
      if (isRetry) this.retryAt = Date.now() + DATABASE_RETRY_AFTER_MS;
      try {
        const [record] = await this.database.query<ThrottlerStorageRecord>(
          INCREMENT_SQL,
          [hash, ttl, limit, blockDuration],
        );
        // Only the retry ends the outage, not a query that began before it.
        if (isRetry) this.useDatabase();
        return record;
      } catch (error) {
        this.useMemory(error);
      }
    }

    this.memory ??= new ThrottlerStorageService();
    return this.memory.increment(
      hash,
      ttl,
      limit,
      blockDuration,
      throttlerName,
    );
  }

  onApplicationShutdown(): void {
    this.memory?.onApplicationShutdown();
  }

  private useMemory(error: unknown): void {
    this.retryAt = Date.now() + DATABASE_RETRY_AFTER_MS;
    // Logged once per outage: parallel requests fail together.
    if (this.memory) return;
    this.memory = new ThrottlerStorageService();
    this.logger.error(
      `Shared rate limits unavailable, counting in memory, error=${dbErrorName(error)}`,
    );
  }

  private useDatabase(): void {
    if (!this.memory) return;
    // Stops its timers. The counts are dropped: the shared ones apply again.
    this.memory.onApplicationShutdown();
    this.memory = null;
    this.logger.log('Shared rate limits available again');
  }
}
