import type { DataSource } from 'typeorm';

import type { ConfigService } from '../src/core/config/config.service';
import { RateLimitDatabase } from '../src/core/throttler/rate-limit-database';
import { RateLimitKeyHasher } from '../src/core/throttler/rate-limit-key-hasher';

/** What one instance of the API needs to count in the test database. */
export function createCounterInstance(dbName: string): {
  database: RateLimitDatabase;
  keys: RateLimitKeyHasher;
} {
  const config = {
    get: (key: string) => (key === 'POSTGRES_DB' ? dbName : process.env[key]),
  } as unknown as ConfigService;
  return {
    database: new RateLimitDatabase(config),
    keys: new RateLimitKeyHasher(config),
  };
}

/**
 * Lets `ms` pass for every counter. The limits use the database clock, which
 * a test can't move, so the stored times are moved back instead.
 */
export async function passTime(db: DataSource, ms: number): Promise<void> {
  await db.query(
    `UPDATE rate_limit_counters SET
       hits = ARRAY(SELECT hit - $1::interval FROM unnest(hits) AS hit),
       window_end = window_end - $1::interval,
       blocked_until = blocked_until - $1::interval`,
    [`${ms} milliseconds`],
  );
}
