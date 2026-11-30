/**
 * The `userId` format of the 1.4 routes: 1–128 ASCII letters, digits, `_`
 * and `-`. The character classes are explicit, so nothing outside ASCII
 * (e.g. `ü`, a full-width digit) can match.
 *
 * Wider than a UUID on purpose: a valid-format id that is not a UUID (e.g.
 * `abc`) passes and becomes 404 after the rights checks.
 *
 * Checked by `ParamFormatGuard` before authentication.
 */
export const USER_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
