/**
 * Kind of a transformation (2.0, "Model"): text formats (2.1) or
 * images (2.2). History filters by it (2.3).
 */
export const TransformationType = {
  FILE: 'file',
  IMAGE: 'image',
} as const;

export type TransformationType =
  (typeof TransformationType)[keyof typeof TransformationType];

/**
 * How a recorded attempt ended (2.0, "History and Audit"). Every attempt
 * that reached the library is recorded with one of the two.
 */
export const TransformationStatus = {
  SUCCESS: 'success',
  ERROR: 'error',
} as const;

export type TransformationStatus =
  (typeof TransformationStatus)[keyof typeof TransformationStatus];

/**
 * Where the saved result of an attempt is (theory 2.4). Public: the history
 * returns it as `storageStatus`.
 */
export const TransformationStorageStatus = {
  NOT_REQUESTED: 'not_requested',
  PENDING: 'pending',
  AVAILABLE: 'available',
  ERROR: 'error',
} as const;

export type TransformationStorageStatus =
  (typeof TransformationStorageStatus)[keyof typeof TransformationStorageStatus];

/**
 * The storage state a successful response can report in `X-Save-Status`
 * (2.4): `available` comes later, from the background save worker.
 */
export type TransformationSaveStatus = Exclude<
  TransformationStorageStatus,
  typeof TransformationStorageStatus.AVAILABLE
>;

/**
 * Safe codes in `storage_error_code` (2.4). Internal: never returned by the
 * API, so they may name the step that failed.
 */
export const TransformationStorageErrorCode = {
  /** The copy for saving could not be put in the waiting area. */
  COPY_FAILED: 'copy_failed',
  /** The waiting copy was gone when the save worker came for it. */
  COPY_MISSING: 'copy_missing',
  /** Storage kept failing until the row was too old to try again. */
  SAVE_TIMED_OUT: 'save_timed_out',
  /** Saved, then deleted by the retention: its deadline passed. */
  EXPIRED: 'expired',
} as const;

export type TransformationStorageErrorCode =
  (typeof TransformationStorageErrorCode)[keyof typeof TransformationStorageErrorCode];
