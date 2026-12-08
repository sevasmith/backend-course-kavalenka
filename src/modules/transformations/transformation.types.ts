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
