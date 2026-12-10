/**
 * The module cleanup contract (1.6, "The Module Cleanup Contract").
 *
 * Every module that stores user data or files registers one eraser. The
 * deletion worker (1.6, 1.3.5) calls all of them in turn, and runs the
 * final anonymization only after every one returned `succeeded`.
 */

/**
 * Safe machine codes an eraser may return with a failure. They go to
 * `deletion_jobs.last_error_code` and to logs, so they never contain PII,
 * storage keys, the `jobId` or an external error text. A new module adds
 * its own codes here.
 */
export const ErasureFailureCode = {
  /** Storage answered `unavailable` or the adapter threw. */
  STORAGE_UNAVAILABLE: 'storage_unavailable',
  /** The module's own data could not be read or written. */
  DATABASE_UNAVAILABLE: 'database_unavailable',
} as const;

export type ErasureFailureCode =
  (typeof ErasureFailureCode)[keyof typeof ErasureFailureCode];

/**
 * What one `eraseUserData` call ended with.
 *
 * - `succeeded`: the module holds no data of this user any more. Also the
 *   answer when there was nothing to delete, or it was deleted by an
 *   earlier run (idempotency).
 * - `retryable_failure`: a temporary problem; the worker tries the job
 *   again after a pause.
 * - `permanent_failure`: retrying will not help; the job becomes `failed`
 *   and needs a manual look. The user stays `deleting` either way.
 */
export type ErasureResult =
  | { outcome: 'succeeded' }
  | {
      outcome: 'retryable_failure' | 'permanent_failure';
      code: ErasureFailureCode;
    };

/**
 * One module's cleanup handler.
 *
 * `eraseUserData` must be idempotent: a repeated call with the same pair is
 * safe and returns `succeeded` again. It returns a result instead of
 * throwing for expected problems, and neither the result nor its logs
 * contain the deleted values, storage keys or the full `jobId`.
 */
export interface UserDataEraser {
  /**
   * Stable, unique name of the module's eraser, e.g. `profile_photo`.
   * Readiness compares it with `REQUIRED_USER_DATA_ERASERS`.
   */
  readonly name: string;
  eraseUserData(userId: string, deletionJobId: string): Promise<ErasureResult>;
}

/** The eraser of the profile photo (`users.photo_key`, 1.5). */
export const PROFILE_PHOTO_ERASER = 'profile_photo';

/** The eraser of transformation history and saved results (2.0, 2.4). */
export const TRANSFORMATIONS_ERASER = 'transformations';

/**
 * Erasers that must be registered for readiness to pass: one per module
 * that stores user data (1.6: "Readiness does not pass if a module stores
 * user data without an eraser").
 *
 * The rest of the `users` row (email, name, password hash) and the
 * challenges are cleared by the final anonymization, not by an eraser.
 */
export const REQUIRED_USER_DATA_ERASERS: readonly string[] = [
  PROFILE_PHOTO_ERASER,
  TRANSFORMATIONS_ERASER,
];
