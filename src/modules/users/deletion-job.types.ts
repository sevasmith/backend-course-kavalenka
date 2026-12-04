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
