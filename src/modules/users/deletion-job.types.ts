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
