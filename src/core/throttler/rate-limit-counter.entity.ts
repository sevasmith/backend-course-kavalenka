import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * One rate-limit counter, shared by all instances of the API. Used by every
 * throttler (`PostgresThrottlerStorage`) and by the failed-login limit
 * (`LoginAttemptLimiter`).
 *
 * All times come from the database clock, so instances with different clocks
 * agree on them.
 *
 * No index besides the key: rows are read only by key, and the cleanup scans
 * a small table once a minute. An index on a time column would have to be
 * updated on every request.
 */
@Entity('rate_limit_counters')
export class RateLimitCounter {
  /**
   * A keyed hash (`RateLimitKeyHasher`), never the IP address, user id or
   * email behind it.
   */
  @PrimaryColumn({ type: 'text' })
  key: string;

  /**
   * The counted hits, each stored as the time it stops counting. An array,
   * not a number: every hit leaves the count on its own (a sliding window),
   * so a client can't send a double portion around a window border. Never
   * longer than the limit plus one: hits over the limit are not added.
   */
  @Column({ type: 'timestamptz', array: true })
  hits: Date[];

  /** End of the current window: what `X-RateLimit-Reset` reports. */
  @Column({ name: 'window_end', type: 'timestamptz' })
  windowEnd: Date;

  /** Set once the limit is exceeded: every hit is refused until then. */
  @Column({ name: 'blocked_until', type: 'timestamptz', nullable: true })
  blockedUntil: Date | null;
}
