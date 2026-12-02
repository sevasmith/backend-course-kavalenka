import { applyDecorators } from '@nestjs/common';
import { Transform } from 'class-transformer';
import { IsEmail, MaxLength, ValidateBy } from 'class-validator';

/** RFC 5321 limit on a whole address; also the registration limit. */
export const EMAIL_MAX_LENGTH = 254;

/** Matches `CHK_users_display_name` in the `users` table. */
export const DISPLAY_NAME_MAX_LENGTH = 80;

/**
 * Unicode whitespace at either end (`\p{White_Space}`). Wider than
 * `String.prototype.trim()`, which keeps e.g. U+0085 (NEL).
 */
const EDGE_WHITESPACE = /^\p{White_Space}+|\p{White_Space}+$/gu;

/**
 * Control characters: `\p{Cc}` is exactly U+0000–U+001F and U+007F–U+009F,
 * the ranges the theory forbids and the DB check rejects.
 */
const CONTROL_CHARACTER = /\p{Cc}/u;

/**
 * Trims and lowercases the email, the rule registration has always used, so
 * every route stores and compares the same form. `+tag`, dots and the domain
 * stay as sent: `a+x@example.com` and `a@example.com` are two addresses.
 * Non-strings are left for the validators.
 */
export function normalizeEmail(value: unknown): unknown {
  return typeof value === 'string' ? value.trim().toLowerCase() : value;
}

/**
 * Trims Unicode whitespace at the edges, then applies NFC, so visually equal
 * names (precomposed `é` vs `e` + U+0301) are stored as the same string.
 * Inner spaces, case and script are kept. Non-strings (`null` included) are
 * left as they are: whether `null` is allowed is the DTO's decision.
 */
export function normalizeDisplayName(value: unknown): unknown {
  return typeof value === 'string'
    ? value.replace(EDGE_WHITESPACE, '').normalize('NFC')
    : value;
}

/**
 * Checks an already normalized name: 1–80 code points (not UTF-16 units, so
 * an emoji counts as one) and no control characters.
 */
export function isValidDisplayName(value: unknown): value is string {
  if (typeof value !== 'string') {
    return false;
  }
  const length = [...value].length;
  return (
    length >= 1 &&
    length <= DISPLAY_NAME_MAX_LENGTH &&
    !CONTROL_CHARACTER.test(value)
  );
}

/**
 * Normalizes, then validates an email field. Shared by registration, login,
 * resend and the 1.5 routes, so the rule can't drift between them.
 */
export function IsUserEmail(): PropertyDecorator {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) => normalizeEmail(value)),
    IsEmail({}, { message: 'email must be a valid email address' }),
    MaxLength(EMAIL_MAX_LENGTH),
  );
}

/**
 * Normalizes, then validates a display name. Doesn't decide whether the
 * field is optional or may be `null`: the DTO adds that.
 */
export function IsDisplayName(): PropertyDecorator {
  return applyDecorators(
    Transform(({ value }: { value: unknown }) => normalizeDisplayName(value)),
    ValidateBy({
      name: 'isDisplayName',
      validator: {
        validate: (value: unknown) => isValidDisplayName(value),
        defaultMessage: () =>
          `displayName must be 1-${DISPLAY_NAME_MAX_LENGTH} characters after trimming, without control characters`,
      },
    }),
  );
}
