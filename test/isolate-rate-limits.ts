import { randomBytes } from 'node:crypto';

/**
 * Gives every e2e file its own rate-limit counters. Jest runs it once per
 * file, before the file is loaded.
 *
 * The counters are rows in PostgreSQL, and many files share the database from
 * `.env` and the same client IP. A row is found by a hash made with
 * `AUDIT_LOG_HMAC_KEY`, so a random key per file means other rows: files that
 * run in parallel, and the next run, start from zero and never touch each
 * other's counters. Nothing has to be cleared: the rows expire, and the
 * cleanup worker of the next running app deletes them.
 *
 * `.env` doesn't overwrite a variable that is already set.
 */
process.env.AUDIT_LOG_HMAC_KEY = randomBytes(32).toString('hex');
