import { timingSafeEqual } from 'node:crypto';

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A SHA-256 HMAC as base64url: 32 bytes → 43 characters, no padding. */
export const HMAC_BASE64URL = /^[A-Za-z0-9_-]{43}$/;

/** Constant-time equality of two strings (any length). */
export function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  // timingSafeEqual throws on different lengths; the length is not secret.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Decodes base64url only in its one canonical form, else `null`. */
export function decodeBase64url(segment: string): Buffer | null {
  if (!BASE64URL.test(segment)) {
    return null;
  }
  const bytes = Buffer.from(segment, 'base64url');
  // Node skips bad characters and stray bits; re-encoding catches that.
  return bytes.toString('base64url') === segment ? bytes : null;
}
