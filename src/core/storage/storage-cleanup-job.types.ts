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
