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
