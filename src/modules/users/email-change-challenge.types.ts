import type { EmailChangeChallenge } from './email-change-challenge.entity';

/**
 * How a Self email change is confirmed. The server picks it from
 * `EMAIL_CHANGE_METHOD` and stores it in the challenge; the client never
 * chooses.
 */
export const EmailChangeChallengeMethod = {
  OTP: 'otp',
  MAGIC_LINK: 'magic_link',
} as const;

export type EmailChangeChallengeMethod =
  (typeof EmailChangeChallengeMethod)[keyof typeof EmailChangeChallengeMethod];

/**
 * Why a challenge was consumed. Null while the challenge is still active.
 *
 * - `confirmed`: the email was changed.
 * - `replaced`: a new email-change request replaced this one.
 * - `attempts_exhausted`: the fifth OTP entry was wrong.
 * - `email_conflict`: the address was taken before the final `UPDATE`.
 * - `admin_override`: an admin changed the email directly via PATCH.
 * - `user_inactive`: the user was blocked or stopped being `active`.
 */
export const EmailChangeChallengeConsumedReason = {
  CONFIRMED: 'confirmed',
  REPLACED: 'replaced',
  ATTEMPTS_EXHAUSTED: 'attempts_exhausted',
  EMAIL_CONFLICT: 'email_conflict',
  ADMIN_OVERRIDE: 'admin_override',
  USER_INACTIVE: 'user_inactive',
} as const;

export type EmailChangeChallengeConsumedReason =
  (typeof EmailChangeChallengeConsumedReason)[keyof typeof EmailChangeChallengeConsumedReason];

/**
 * Both methods live 10 minutes, counted from `last_sent_at`.
 */
export const EMAIL_CHANGE_CHALLENGE_TTL_SECONDS = 600;

/**
 * A new email (by a new request or a resend) only 60 seconds after
 * `last_sent_at`.
 */
export const EMAIL_CHANGE_RESEND_AFTER_SECONDS = 60;

/**
 * OTP entries per challenge. The fifth can still succeed; the fifth wrong
 * one consumes the challenge as `attempts_exhausted`.
 */
export const EMAIL_CHANGE_MAX_ATTEMPTS = 5;

/** 400: the challenge is unknown, not this user's, or no longer usable. */
export const INVALID_EMAIL_CHANGE_CHALLENGE_MESSAGE =
  'Invalid or expired email change challenge';

/** 429: the fifth OTP was wrong; the user starts a new email change. */
export const EMAIL_CHANGE_ATTEMPTS_EXHAUSTED_MESSAGE =
  'Too many incorrect confirmation attempts, start the email change again';

/** 409: an admin changed the email, or the address was taken first. */
export const EMAIL_CHANGE_CHALLENGE_CANCELLED_MESSAGE =
  'Email change was cancelled, start it again if still needed';

/**
 * 409: the new address is the current one or already used. One message for
 * both, so a client cannot learn whether another account has the address.
 */
export const EMAIL_UNAVAILABLE_MESSAGE =
  'This email address cannot be used, choose another one';

/** 429: an email for this challenge was sent less than 60 seconds ago. */
export const EMAIL_CHANGE_TOO_SOON_MESSAGE =
  'Confirmation email was sent recently, try again later';

export interface CreatedEmailChangeChallenge {
  challenge: EmailChangeChallenge;
  /**
   * The plain OTP code or magic link secret. It goes only into the email to
   * `newEmail` and is never stored or returned to the client.
   */
  secret: string;
}

/**
 * The 202 body of initiation and resend. No email, code, token or hash.
 */
export interface EmailChangeAccepted {
  confirmationRequired: true;
  method: EmailChangeChallengeMethod;
  challengeId: string;
  expiresInSeconds: number;
  resendAfterSeconds: number;
}

/**
 * Parts of the magic link token `challengeId.secret`. The secret is never
 * stored.
 */
export interface EmailChangeMagicLinkToken {
  challengeId: string;
  secret: string;
}
