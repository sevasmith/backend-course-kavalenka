import type { DeletionJob } from './deletion-job.entity';

/**
 * State of an accepted user deletion (1.6, "Deleting a User").
 *
 * - `queued`: waiting for the worker (new, or retrying after a failure).
 * - `running`: a worker holds the job until `lease_until`.
 * - `succeeded`: the data is cleared and the user is `deleted`.
 * - `failed`: all attempts are used up; the job needs a manual look.
 */
export const DeletionJobStatus = {
  QUEUED: 'queued',
  RUNNING: 'running',
  SUCCEEDED: 'succeeded',
  FAILED: 'failed',
} as const;

export type DeletionJobStatus =
  (typeof DeletionJobStatus)[keyof typeof DeletionJobStatus];

/**
 * The result of the shared acceptance step (1.6 §1.3.2 steps 9-11,
 * §1.3.3 steps 7-11). `created: false` means the user already had a job
 * (with any key): nothing was changed, and the caller answers 202 with it
 * (Self consumes its challenge as `job_exists`, Admin re-queues `failed`).
 */
export interface DeletionAcceptance {
  job: DeletionJob;
  created: boolean;
}

/** 409: the `Idempotency-Key` is already the `jobId` of another user. */
export const DELETION_KEY_CONFLICT_MESSAGE =
  'Idempotency-Key is already used for another deletion';

/**
 * 503: the user is `deleting` / `deleted` but has no job. Should never
 * happen (both are written in one transaction); reported, not repaired.
 */
export const DELETION_CONSISTENCY_MESSAGE =
  'Account deletion is temporarily unavailable';

/**
 * Worker runs per job, the first one included (1.6: "retried up to five
 * times with a one-minute pause"). The fifth failed run moves the job to
 * `failed`; the user stays `deleting`.
 */
export const DELETION_MAX_RUNS = 5;

/** Pause before a retryable failure is tried again (1.6: one minute). */
export const DELETION_RETRY_DELAY_SECONDS = 60;

/** How often each instance looks for a due deletion job. */
export const DELETION_POLL_INTERVAL_MS = 10_000;

/**
 * `last_error_code` values the worker itself writes, next to the codes the
 * erasers return (`ErasureFailureCode`). Safe machine codes only.
 *
 * - `eraser_threw`: an eraser broke its contract and threw instead of
 *   returning a result; treated as retryable.
 * - `finalization_failed`: the final anonymization transaction failed.
 * - `photo_still_present`: the finalization found the profile photo object
 *   still in storage; retryable (the next run's eraser deletes it again).
 * - `consistency_violation`: the finalization found the user or the job in
 *   a state the deletion can't continue from (user missing or not
 *   `deleting`). Retryable like every finalization that did not commit
 *   (1.6 §1.3.5, step 6); after the last run the job is `failed` and needs
 *   a manual look.
 * - `lease_expired`: the last allowed run never reported back (the process
 *   crashed or ran past its lease), so no run is left.
 */
export const DeletionWorkerErrorCode = {
  ERASER_THREW: 'eraser_threw',
  FINALIZATION_FAILED: 'finalization_failed',
  LEASE_EXPIRED: 'lease_expired',
  PHOTO_STILL_PRESENT: 'photo_still_present',
  CONSISTENCY_VIOLATION: 'consistency_violation',
} as const;

export type DeletionWorkerErrorCode =
  (typeof DeletionWorkerErrorCode)[keyof typeof DeletionWorkerErrorCode];

/**
 * The columns the worker needs from a job it claimed. `attempts` is the
 * value after the claim and serves as a fencing token: every later write
 * of this run requires the job to still be `running` with the same
 * `attempts`, so a run whose lease expired and was taken over by another
 * worker can no longer change the job.
 */
export interface ClaimedDeletionJob {
  id: string;
  userId: string;
  attempts: number;
}
