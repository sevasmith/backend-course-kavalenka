import { randomBytes } from 'node:crypto';

/**
 * Prefix of every saved transformation result (2.4). Its own folder, so the
 * avatar orphan sweep (1.5), which lists only `avatars/`, never sees it.
 */
export const SAVED_RESULT_KEY_PREFIX = 'transformations/';

/** 128 random bits: the same strength as the avatar keys (1.5). */
export const SAVED_RESULT_KEY_RANDOM_BYTES = 16;

const SAVED_RESULT_KEY_PATTERN = new RegExp(
  `^${SAVED_RESULT_KEY_PREFIX}[0-9a-f]{${SAVED_RESULT_KEY_RANDOM_BYTES * 2}}$`,
);

/**
 * `transformations/<128 random bits as hex>`.
 *
 * Only random bytes: no `userId`, email, original name or format, so a key
 * seen in a log or a bucket listing tells nothing about its owner. The row
 * in `transformations` links the key to its user, and the download takes
 * the content type from `target_format`, so the key needs no extension.
 */
export function generateSavedResultKey(): string {
  return `${SAVED_RESULT_KEY_PREFIX}${randomBytes(SAVED_RESULT_KEY_RANDOM_BYTES).toString('hex')}`;
}

/**
 * `true` only for a key made by `generateSavedResultKey`. Checked before a
 * key becomes a file path, so a broken value (`../x`, an avatar key) can
 * never reach a file outside the waiting area.
 */
export function isSavedResultKey(key: string): boolean {
  return SAVED_RESULT_KEY_PATTERN.test(key);
}
