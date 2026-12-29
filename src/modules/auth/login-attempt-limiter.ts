import { HttpException, HttpStatus, Injectable } from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { RateLimitDatabase } from '@/core/throttler/rate-limit-database';
import { RateLimitKeyHasher } from '@/core/throttler/rate-limit-key-hasher';

/** task.md: no more than 5 failed logins per (email + IP)… */
export const LOGIN_FAILURE_LIMIT = 5;
/** …within 15 minutes. */
export const LOGIN_FAILURE_WINDOW_MS = 15 * 60 * 1000;

export const LOGIN_FAILURES_EXCEEDED_MESSAGE =
  'Too many failed login attempts, try again later';

/** The name of the limit in the shared counters table. */
const LOGIN_FAILURES_LIMIT_NAME = 'login_failures';

/** One reserved failure: what `reset` and `release` need to find it again. */
export interface LoginAttemptSlot {
  /** The keyed hash of the pair. */
  key: string;
  /**
   * When the slot leaves the window, as PostgreSQL printed it: a `Date`
   * would lose the microseconds, and `release` could not find the slot.
   */
  expiresAt: string;
}

/**
 * Records one failure, unless the pair already has $3 of them in the window.
 * $1 key, $2 window (ms). No row comes back when the pair is over the limit.
 *
 * The check and the reservation are one statement, and `ON CONFLICT` locks
 * the row first: parallel requests, on any instance, go one after another
 * and each one sees the slots reserved before it.
 */
const RESERVE_SQL = `
  INSERT INTO rate_limit_counters AS counter (key, hits, window_end)
  VALUES (
    $1,
    ARRAY[now() + make_interval(secs => $2::float8 / 1000)],
    now() + make_interval(secs => $2::float8 / 1000)
  )
  ON CONFLICT (key) DO UPDATE SET
    hits = ARRAY(
      SELECT hit FROM unnest(counter.hits) AS hit WHERE hit > now()
    ) || EXCLUDED.hits,
    window_end = EXCLUDED.window_end
  WHERE (
    SELECT count(*) FROM unnest(counter.hits) AS hit WHERE hit > now()
  ) < $3::int
  RETURNING hits[cardinality(hits)]::text AS "expiresAt"`;

/** Seconds until the oldest failure leaves the window and frees a slot. */
const RETRY_AFTER_SQL = `
  SELECT ceil(extract(epoch FROM min(hit) - now()))::int AS "seconds"
  FROM rate_limit_counters, unnest(hits) AS hit
  WHERE key = $1 AND hit > now()`;

const RESET_SQL = `DELETE FROM rate_limit_counters WHERE key = $1`;

/** Removes one slot, even if a parallel request reserved an equal one. */
const RELEASE_SQL = `
  UPDATE rate_limit_counters SET
    hits = hits[:array_position(hits, $2::timestamptz) - 1]
      || hits[array_position(hits, $2::timestamptz) + 1:]
  WHERE key = $1 AND $2::timestamptz = ANY(hits)`;

/**
 * Counts failed password checks per (email + IP) in a sliding 15-minute
 * window, in PostgreSQL, so all instances of the API share the count. The
 * pair is stored only as a keyed hash. `RateLimitCleanupWorker` deletes the
 * rows nobody came back to.
 *
 * A slot is reserved *before* the password is checked, and counted as a
 * failure until the caller says otherwise. So parallel requests can't all
 * slip past the limit while their hash checks are still running.
 *
 * Unknown emails are counted the same way as known ones, so a 429 doesn't
 * reveal whether an account exists. The account itself is never locked: the
 * limit is per email *and* IP, so an attacker can't lock someone else out.
 *
 * A database error is thrown as it is, and the caller answers 503. Unlike
 * the throttlers, there is no fallback to memory: login needs the database
 * anyway, and this limit protects passwords.
 */
@Injectable()
export class LoginAttemptLimiter {
  constructor(
    private readonly database: RateLimitDatabase,
    private readonly keys: RateLimitKeyHasher,
  ) {}

  /**
   * Throws 429 when the pair already has 5 failures in the window, before any
   * hash is computed. Otherwise records one failure and returns its slot.
   */
  async reserve(email: string, ip: string): Promise<LoginAttemptSlot> {
    const key = this.keys.hash(LOGIN_FAILURES_LIMIT_NAME, `${ip} ${email}`);

    const [slot] = await this.database.query<{ expiresAt: string }>(
      RESERVE_SQL,
      [key, LOGIN_FAILURE_WINDOW_MS, LOGIN_FAILURE_LIMIT],
    );
    if (slot) {
      return { key, expiresAt: slot.expiresAt };
    }

    const [retryAfter] = await this.database.query<{ seconds: number | null }>(
      RETRY_AFTER_SQL,
      [key],
    );
    throw new HttpException(
      apiError(ErrorCode.RATE_LIMIT_EXCEEDED, LOGIN_FAILURES_EXCEEDED_MESSAGE, {
        // `null` when the failures were cleared in between.
        retryAfterSeconds: Math.max(1, retryAfter?.seconds ?? 1),
      }),
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }

  /** The password was right: forget the pair's earlier failures too. */
  async reset(slot: LoginAttemptSlot): Promise<void> {
    await this.database.query(RESET_SQL, [slot.key]);
  }

  /**
   * The check didn't finish for a reason that isn't a wrong password (e.g. the
   * database is down): give this one slot back.
   */
  async release(slot: LoginAttemptSlot): Promise<void> {
    await this.database.query(RELEASE_SQL, [slot.key, slot.expiresAt]);
  }
}
