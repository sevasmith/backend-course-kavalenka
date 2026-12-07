import type { DeletionChallenge } from './deletion-challenge.entity';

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

/** Both methods live 10 minutes, counted from `last_sent_at`. */
export const DELETION_CHALLENGE_TTL_SECONDS = 600;

/** The fifth wrong OTP consumes the challenge as `attempts_exhausted`. */
export const DELETION_CHALLENGE_MAX_ATTEMPTS = 5;

/**
 * A new email (by a new request or a resend) only 60 seconds after
 * `last_sent_at`.
 */
export const DELETION_CHALLENGE_RESEND_AFTER_SECONDS = 60;

/** 400: the challenge is unknown, not this user's, or no longer usable. */
export const INVALID_DELETION_CHALLENGE_MESSAGE =
  'Invalid or expired deletion challenge';

/** 429: the fifth OTP was wrong; the user starts a new deletion challenge. */
export const DELETION_ATTEMPTS_EXHAUSTED_MESSAGE =
  'Too many incorrect confirmation attempts, request a new deletion challenge';

/** 409: the user already has a deletion job; no new challenge is needed. */
export const DELETION_JOB_EXISTS_MESSAGE =
  'Account deletion has already been accepted';

/** 429: an email for this challenge was sent less than 60 seconds ago. */
export const DELETION_CHALLENGE_TOO_SOON_MESSAGE =
  'Confirmation email was sent recently, try again later';

export interface CreatedDeletionChallenge {
  challenge: DeletionChallenge;
  /**
   * The plain OTP code or magic link secret. It goes only into the email to
   * the user's current address and is never stored or returned to the client.
   */
  secret: string;
}

/**
 * The 202 body of initiation and resend. No email, code, token or hash.
 */
export interface DeletionChallengeAccepted {
  confirmationRequired: true;
  method: DeletionChallengeMethod;
  challengeId: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

/** The two parts of a magic link token `challengeId.secret`. */
export interface DeletionMagicLinkToken {
  challengeId: string;
  secret: string;
}
