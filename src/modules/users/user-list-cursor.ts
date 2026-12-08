import {
  BadRequestException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac, timingSafeEqual } from 'node:crypto';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { UserListCursorKeys } from './user-list-cursor-keys';
import {
  UserListOrder,
  UserListQuery,
  userListQueryTag,
  UserListSort,
} from './user-list-query';

/** Payload format version. Bump it on an incompatible change. */
const CURSOR_VERSION = 1;

/** Domain prefix of the signature, so it can't pass for a `queryTag`. */
const CURSOR_SIGNATURE_DOMAIN = 'users-list-cursor';

/** A traversal lives 15 minutes from its first page (theory 1.7). */
export const USER_LIST_CURSOR_TTL_MS = 15 * 60 * 1000;

/**
 * How far in the future `issuedAt` may be: the clock skew between app
 * instances that the theory allows for key rotation (30 s).
 */
const MAX_CLOCK_SKEW_MS = 30 * 1000;

/** Far above a real cursor (~500 chars); stops work on huge input early. */
const MAX_CURSOR_LENGTH = 1024;

const BASE64URL = /^[A-Za-z0-9_-]+$/;

/** A SHA-256 HMAC as base64url: 32 bytes → 43 characters, no padding. */
const HMAC_BASE64URL = /^[A-Za-z0-9_-]{43}$/;

/**
 * RFC 3339 UTC with up to microseconds. Postgres `timestamptz` keeps
 * microseconds, and a cursor that dropped them would skip or repeat rows
 * created within the same millisecond, so DB timestamps stay strings here.
 */
const RFC3339_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;

/** `users.id` as Postgres prints a `uuid`: lowercase hex. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The payload fields in their canonical order. */
const PAYLOAD_KEYS = [
  'v',
  'kid',
  'sort',
  'order',
  'snapshotAt',
  'lastSortValue',
  'lastTieBreaker',
  'queryTag',
  'issuedAt',
  'expiresAt',
] as const;

/**
 * What stays fixed for a whole traversal: the snapshot boundary from the DB
 * clock and the lifetime set on the first page.
 */
export interface UserListTraversal {
  snapshotAt: string;
  issuedAt: string;
  expiresAt: string;
}

/**
 * Where the previous page ended: the last returned row's sort value and its
 * tie-breaker. Sorted by `createdAt`: (`createdAt`, `id`); by `id`:
 * (`id`, `createdAt`). Timestamps as RFC 3339 strings from the database.
 */
export interface UserListCursorPosition {
  lastSortValue: string;
  lastTieBreaker: string;
}

/** A verified cursor: the traversal plus the position to continue from. */
export interface UserListCursor
  extends UserListTraversal, UserListCursorPosition {
  sort: UserListSort;
  order: UserListOrder;
}

interface UserListCursorPayload extends UserListCursor {
  v: number;
  kid: string;
  queryTag: string;
}

function invalidCursor(): BadRequestException {
  return new BadRequestException(
    apiError(ErrorCode.INVALID_CURSOR, 'The cursor is invalid or expired'),
  );
}

/**
 * Why the cursor could not be signed or verified (a 503 audit category):
 * - `cursor_key`: the key ring is not ready;
 * - `hmac`: the HMAC operation itself failed.
 */
export type UserListCursorFailureReason = 'cursor_key' | 'hmac';

/** A 503 that knows its reason; the body is the neutral `service_unavailable`. */
export class UserListCursorUnavailableError extends ServiceUnavailableException {
  constructor(readonly reason: UserListCursorFailureReason) {
    super(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'User list cursor key is not ready',
      ),
    );
  }
}

function keyNotReady(): UserListCursorUnavailableError {
  return new UserListCursorUnavailableError('cursor_key');
}

/**
 * Runs a step that uses HMAC (theory 1.7 §1.4: "the HMAC operation is
 * unavailable" is a 503). Our own 400 `invalid_cursor` and 503 pass through
 * unchanged; anything else (an error thrown by `node:crypto`) is not the
 * client's fault and not a bug in the request, so it becomes the same
 * neutral 503 instead of a 500.
 */
function withHmac<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof HttpException) {
      throw error;
    }
    throw new UserListCursorUnavailableError('hmac');
  }
}

function isTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    RFC3339_UTC.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}

function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID.test(value);
}

/** Constant-time equality of two strings (any length). */
function safeEqual(a: string, b: string): boolean {
  const left = Buffer.from(a);
  const right = Buffer.from(b);
  // timingSafeEqual throws on different lengths; the length is not secret.
  return left.length === right.length && timingSafeEqual(left, right);
}

/** Decodes base64url only in its one canonical form, else `null`. */
function decodeBase64url(segment: string): Buffer | null {
  if (!BASE64URL.test(segment)) {
    return null;
  }
  const bytes = Buffer.from(segment, 'base64url');
  // Node skips bad characters and stray bits; re-encoding catches that.
  return bytes.toString('base64url') === segment ? bytes : null;
}

function sign(payloadSegment: string, key: Buffer): string {
  return createHmac('sha256', key)
    .update(`${CURSOR_SIGNATURE_DOMAIN}:`)
    .update(payloadSegment)
    .digest('base64url');
}

/** Exactly the payload keys, in canonical order, with valid values. */
function isValidPayload(value: unknown): value is UserListCursorPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (Object.keys(value).join(',') !== PAYLOAD_KEYS.join(',')) {
    return false;
  }
  const p = value as Record<string, unknown>;
  const positionIsValid =
    p.sort === 'createdAt'
      ? isTimestamp(p.lastSortValue) && isUuid(p.lastTieBreaker)
      : p.sort === 'id' &&
        isUuid(p.lastSortValue) &&
        isTimestamp(p.lastTieBreaker);

  return (
    p.v === CURSOR_VERSION &&
    typeof p.kid === 'string' &&
    (p.order === 'asc' || p.order === 'desc') &&
    positionIsValid &&
    isTimestamp(p.snapshotAt) &&
    typeof p.queryTag === 'string' &&
    HMAC_BASE64URL.test(p.queryTag) &&
    isTimestamp(p.issuedAt) &&
    isTimestamp(p.expiresAt)
  );
}

/**
 * Signs and verifies the user-list cursor (theory 1.7 §1.3.2):
 * `base64url(payload JSON).base64url(HMAC-SHA256)`.
 *
 * Signed, not encrypted: the payload is readable, so it holds no PII (no
 * email, name or status), only ids, timestamps and the keyed `queryTag`.
 */
@Injectable()
export class UserListCursorCodec {
  constructor(private readonly keys: UserListCursorKeys) {}

  /**
   * The traversal of a first page: `snapshotAt` from the DB clock,
   * `issuedAt` now, `expiresAt` 15 minutes later. Later pages reuse the
   * traversal from their cursor, so the TTL is never extended.
   */
  startTraversal(snapshotAt: string, now = new Date()): UserListTraversal {
    return {
      snapshotAt,
      issuedAt: now.toISOString(),
      expiresAt: new Date(
        now.getTime() + USER_LIST_CURSOR_TTL_MS,
      ).toISOString(),
    };
  }

  /**
   * Signs the next-page cursor with the active key. 503 if the key is not
   * ready or the HMAC fails.
   */
  encode(
    query: UserListQuery,
    traversal: UserListTraversal,
    position: UserListCursorPosition,
  ): string {
    return withHmac(() => this.signCursor(query, traversal, position));
  }

  /**
   * Verifies a received cursor against the current (normalized) query.
   * Every failure is the same 400 `invalid_cursor`; only a key ring that
   * is not ready, or an HMAC that fails, is a 503.
   */
  decode(
    cursor: string,
    query: UserListQuery,
    now = new Date(),
  ): UserListCursor {
    return withHmac(() => this.verifyCursor(cursor, query, now));
  }

  private signCursor(
    query: UserListQuery,
    traversal: UserListTraversal,
    position: UserListCursorPosition,
  ): string {
    const active = this.keys.activeKey();
    if (!active) {
      throw keyNotReady();
    }

    // Built field by field, so the key order is always PAYLOAD_KEYS.
    const payload: UserListCursorPayload = {
      v: CURSOR_VERSION,
      kid: active.kid,
      sort: query.sort,
      order: query.order,
      snapshotAt: traversal.snapshotAt,
      lastSortValue: position.lastSortValue,
      lastTieBreaker: position.lastTieBreaker,
      queryTag: userListQueryTag(query, active.key),
      issuedAt: traversal.issuedAt,
      expiresAt: traversal.expiresAt,
    };
    const payloadSegment = Buffer.from(JSON.stringify(payload)).toString(
      'base64url',
    );
    return `${payloadSegment}.${sign(payloadSegment, active.key)}`;
  }

  private verifyCursor(
    cursor: string,
    query: UserListQuery,
    now = new Date(),
  ): UserListCursor {
    if (!this.keys.isReady()) {
      throw keyNotReady();
    }
    if (cursor.length > MAX_CURSOR_LENGTH) {
      throw invalidCursor();
    }

    const parts = cursor.split('.');
    if (parts.length !== 2) {
      throw invalidCursor();
    }
    const [payloadSegment, signature] = parts;
    const payloadBytes = decodeBase64url(payloadSegment);
    if (!payloadBytes || !HMAC_BASE64URL.test(signature)) {
      throw invalidCursor();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadBytes.toString('utf8'));
    } catch {
      throw invalidCursor();
    }

    // The kid is read before the signature is checked: it only picks the
    // key. An unknown kid is a 400, never a search through other keys.
    const kid = (parsed as { kid?: unknown } | null)?.kid;
    const key = typeof kid === 'string' ? this.keys.keyFor(kid) : undefined;
    if (!key || !safeEqual(signature, sign(payloadSegment, key))) {
      throw invalidCursor();
    }

    if (!isValidPayload(parsed)) {
      throw invalidCursor();
    }

    const issuedAt = Date.parse(parsed.issuedAt);
    const expiresAt = Date.parse(parsed.expiresAt);
    if (
      issuedAt > now.getTime() + MAX_CLOCK_SKEW_MS ||
      expiresAt - issuedAt !== USER_LIST_CURSOR_TTL_MS ||
      now.getTime() >= expiresAt
    ) {
      throw invalidCursor();
    }

    // The tag covers sort and order too; checking them directly is cheap.
    if (
      parsed.sort !== query.sort ||
      parsed.order !== query.order ||
      !safeEqual(parsed.queryTag, userListQueryTag(query, key))
    ) {
      throw invalidCursor();
    }

    return {
      sort: parsed.sort,
      order: parsed.order,
      snapshotAt: parsed.snapshotAt,
      lastSortValue: parsed.lastSortValue,
      lastTieBreaker: parsed.lastTieBreaker,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
    };
  }
}
