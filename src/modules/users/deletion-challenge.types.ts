/**
 * How a Self account deletion is confirmed. The server picks it from
 * `DELETION_CONFIRMATION_METHOD` and stores it in the challenge; the client
 * never chooses.
 */
export const DeletionChallengeMethod = {
  OTP: 'otp',
  MAGIC_LINK: 'magic_link',
} as const;

export type DeletionChallengeMethod =
  (typeof DeletionChallengeMethod)[keyof typeof DeletionChallengeMethod];

/**
 * Why a challenge was consumed. Null while the challenge is still active.
 *
 * - `confirmed`: the deletion was accepted and a deletion job created.
 * - `replaced`: a new deletion-challenge request replaced this one.
 * - `attempts_exhausted`: the fifth OTP entry was wrong.
 * - `job_exists`: a deletion job for the user already exists.
 * - `user_inactive`: the user was blocked or stopped being `active`.
 */
export const DeletionChallengeConsumedReason = {
  CONFIRMED: 'confirmed',
  REPLACED: 'replaced',
  ATTEMPTS_EXHAUSTED: 'attempts_exhausted',
  JOB_EXISTS: 'job_exists',
  USER_INACTIVE: 'user_inactive',
} as const;

export type DeletionChallengeConsumedReason =
  (typeof DeletionChallengeConsumedReason)[keyof typeof DeletionChallengeConsumedReason];
