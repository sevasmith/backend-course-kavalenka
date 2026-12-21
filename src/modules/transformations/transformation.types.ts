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
 * Where the saved result of an attempt is (theory 2.3 §1.3.4). Saving comes
 * with 2.4; until then every history item is `not_requested`.
 */
export const TransformationStorageStatus = {
  NOT_REQUESTED: 'not_requested',
  PENDING: 'pending',
  AVAILABLE: 'available',
  ERROR: 'error',
} as const;

export type TransformationStorageStatus =
  (typeof TransformationStorageStatus)[keyof typeof TransformationStorageStatus];
