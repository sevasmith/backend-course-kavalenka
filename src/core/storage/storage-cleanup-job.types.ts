/**
 * Why a storage object has to be deleted (1.5, "Partial Storage and Mail
 * Failures").
 *
 * - `photo_replaced`: a new photo was uploaded, the old object is obsolete.
 * - `photo_cleared`: the user removed their photo.
 * - `orphan_upload`: an object was written, but no profile ever pointed to it
 *   (the transaction rolled back and the immediate delete also failed).
 */
export const StorageCleanupJobReason = {
  PHOTO_REPLACED: 'photo_replaced',
  PHOTO_CLEARED: 'photo_cleared',
  ORPHAN_UPLOAD: 'orphan_upload',
} as const;

export type StorageCleanupJobReason =
  (typeof StorageCleanupJobReason)[keyof typeof StorageCleanupJobReason];

/**
 * - `queued`: waiting for the worker (new, or retrying after a failure).
 * - `succeeded`: the object is deleted, or storage answered `not_found`.
 * - `failed`: all attempts are used up; the object needs a manual look.
 */
export const StorageCleanupJobStatus = {
  QUEUED: 'queued',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
} as const;

export type StorageCleanupJobStatus =
  (typeof StorageCleanupJobStatus)[keyof typeof StorageCleanupJobStatus];

/**
 * Worker runs per job, the first one included (1.5: "up to 5 attempts").
 * After the last failure the job moves to `failed`.
 */
export const CLEANUP_MAX_ATTEMPTS = 5;

/** Pause after a failed attempt (1.5: "a one-minute pause"). */
export const CLEANUP_RETRY_DELAY_SECONDS = 60;

/**
 * How long a claimed job stays hidden from other instances. It must be
 * longer than the slowest batch: otherwise a second instance claims the
 * same job while the first one still holds it, and a failure is counted
 * twice. Worst case: `CLEANUP_BATCH_SIZE` (20) deletes of about 10 s each
 * (S3 timeout × attempts) = 200 s. A crashed instance delays its jobs by
 * this much, which is fine for a background cleanup.
 */
export const CLEANUP_CLAIM_SECONDS = 300;

/** How often each instance looks for due jobs. */
export const CLEANUP_POLL_INTERVAL_MS = 10_000;

/** Jobs one instance claims per run, so one tick stays short. */
export const CLEANUP_BATCH_SIZE = 20;

/** `last_error_code` when storage answered `unavailable` or threw. */
export const CLEANUP_ERROR_STORAGE_UNAVAILABLE = 'storage_unavailable';
