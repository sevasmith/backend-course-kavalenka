import {
  BadRequestException,
  HttpException,
  Injectable,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHmac } from 'node:crypto';

import {
  decodeBase64url,
  HMAC_BASE64URL,
  safeEqual,
} from '@/core/cursor/cursor-encoding';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { parseUtcDateTime } from '@/core/time/utc-date-time';
import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';
import {
  serializeTransformationHistoryQuery,
  TransformationHistoryQuery,
} from './transformation-history-query';

/** Payload format version. Bump it on an incompatible change. */
const CURSOR_VERSION = 1;

/**
 * Domain prefix of the signature. The history has its own keys anyway; the
 * prefix also keeps this signature from ever matching another HMAC made
 * with the same key for a different purpose.
 */
const CURSOR_SIGNATURE_DOMAIN = 'transformations-history-cursor';

/**
 * A traversal lives 15 minutes from its first page, like the user list
 * (1.7). Theory 2.3 sets no lifetime: our choice, to confirm with the
 * mentor (plan 2.3, Note 1). It also bounds how long an old key must stay
 * in the ring after rotation.
 */
export const HISTORY_CURSOR_TTL_MS = 15 * 60 * 1000;

/** How far in the future `issuedAt` may be: clock skew between instances. */
const MAX_CLOCK_SKEW_MS = 30 * 1000;

/** Far above a real cursor (~600 chars); stops work on huge input early. */
const MAX_CURSOR_LENGTH = 1024;

/** `transformations.id` as Postgres prints a `uuid`: lowercase hex. */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** The payload fields in their canonical order. */
const PAYLOAD_KEYS = [
  'v',
  'kid',
  'snapshotAt',
  'lastCreatedAt',
  'lastId',
  'query',
  'issuedAt',
  'expiresAt',
] as const;

/**
 * What stays fixed for a whole traversal: the snapshot boundary from the DB
 * clock (task 4) and the lifetime set on the first page.
 */
export interface TransformationHistoryTraversal {
  snapshotAt: string;
  issuedAt: string;
  expiresAt: string;
}

/**
 * Where the previous page ended: the last returned row's `created_at` and
 * `id`. `lastCreatedAt` is a canonical UTC string with microseconds (see
 * `parseUtcDateTime`): a JS `Date` keeps only milliseconds, and rows
 * created within the same millisecond would be skipped or repeated.
 */
export interface TransformationHistoryCursorPosition {
  lastCreatedAt: string;
  lastId: string;
}

/** A verified cursor: the traversal plus the position to continue from. */
export interface TransformationHistoryCursor
  extends TransformationHistoryTraversal, TransformationHistoryCursorPosition {}

/**
 * The payload as written. `query` is the canonical set itself (theory 2.3
 * §1.3.5), missing filters as `null`. It holds no PII, only formats, enums
 * and dates, so unlike the 1.7 `queryTag` it needs no hiding.
 */
interface TransformationHistoryCursorPayload extends TransformationHistoryCursor {
  v: number;
  kid: string;
  query: unknown[];
}

/**
 * The 400 for any bad cursor. The body is the plain `bad_request`: theory
 * 2.3 gives one 400 for the query, the period and the cursor, unlike 1.7
 * with its own `invalid_cursor`. The class is how the audit log still tells
 * a bad cursor from a bad query.
 */
export class TransformationHistoryCursorInvalidError extends BadRequestException {
  constructor() {
    super(apiError(ErrorCode.BAD_REQUEST, 'The cursor is invalid or expired'));
  }
}

/**
 * Why the cursor could not be signed or verified (a 503 audit category):
 * - `cursor_key`: the key ring is not ready;
 * - `hmac`: the HMAC operation itself failed.
 */
export type TransformationHistoryCursorFailureReason = 'cursor_key' | 'hmac';

/** A 503 that knows its reason; the body is the neutral `service_unavailable`. */
export class TransformationHistoryCursorUnavailableError extends ServiceUnavailableException {
  constructor(readonly reason: TransformationHistoryCursorFailureReason) {
    super(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'Transformation history cursor key is not ready',
      ),
    );
  }
}

/**
 * Runs a step that uses HMAC. Our own 400 and 503 pass through; any other
 * error (thrown by `node:crypto`) is not the client's fault, so it becomes
 * the same neutral 503 instead of a 500.
 */
function withHmac<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    if (error instanceof HttpException) {
      throw error;
    }
    throw new TransformationHistoryCursorUnavailableError('hmac');
  }
}

/** A timestamp exactly in the canonical form `parseUtcDateTime` returns. */
function isCanonicalTimestamp(value: unknown): value is string {
  return typeof value === 'string' && parseUtcDateTime(value) === value;
}

/** An ISO time as `Date#toISOString` writes it (milliseconds, `Z`). */
function isIsoTime(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

function sign(payloadSegment: string, key: Buffer): string {
  return createHmac('sha256', key)
    .update(`${CURSOR_SIGNATURE_DOMAIN}:`)
    .update(payloadSegment)
    .digest('base64url');
}

/** Exactly the payload keys, in canonical order, with valid values. */
function isValidPayload(
  value: unknown,
): value is TransformationHistoryCursorPayload {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  if (Object.keys(value).join(',') !== PAYLOAD_KEYS.join(',')) {
    return false;
  }
  const p = value as Record<string, unknown>;
  return (
    p.v === CURSOR_VERSION &&
    typeof p.kid === 'string' &&
    isCanonicalTimestamp(p.snapshotAt) &&
    isCanonicalTimestamp(p.lastCreatedAt) &&
    typeof p.lastId === 'string' &&
    UUID.test(p.lastId) &&
    Array.isArray(p.query) &&
    isIsoTime(p.issuedAt) &&
    isIsoTime(p.expiresAt)
  );
}

/**
 * Signs and verifies the history cursor (theory 2.3 §1.3.5, task.md):
 * `base64url(payload JSON).base64url(HMAC-SHA256)`.
 *
 * Signed, not encrypted: the client can read the payload but not change it.
 * It holds only ids, timestamps and the filter set, no PII.
 */
@Injectable()
export class TransformationHistoryCursorCodec {
  constructor(private readonly keys: TransformationHistoryCursorKeys) {}

  /**
   * The traversal of a first page: `snapshotAt` from the DB clock (task 4),
   * `issuedAt` now, `expiresAt` 15 minutes later. Later pages reuse the
   * traversal from their cursor, so the lifetime is never extended.
   */
  startTraversal(
    snapshotAt: string,
    now = new Date(),
  ): TransformationHistoryTraversal {
    return {
      snapshotAt,
      issuedAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + HISTORY_CURSOR_TTL_MS).toISOString(),
    };
  }

  /**
   * Signs the next-page cursor with the active key. 503 if the key is not
   * ready or the HMAC fails.
   */
  encode(
    query: TransformationHistoryQuery,
    traversal: TransformationHistoryTraversal,
    position: TransformationHistoryCursorPosition,
  ): string {
    return withHmac(() => this.signCursor(query, traversal, position));
  }

  /**
   * Verifies a received cursor against the current canonical query. Every
   * failure is the same 400 `bad_request`, so the client can't learn
   * which check failed; only a key ring that is not ready, or an HMAC that
   * fails, is a 503.
   */
  decode(
    cursor: string,
    query: TransformationHistoryQuery,
    now = new Date(),
  ): TransformationHistoryCursor {
    return withHmac(() => this.verifyCursor(cursor, query, now));
  }

  private signCursor(
    query: TransformationHistoryQuery,
    traversal: TransformationHistoryTraversal,
    position: TransformationHistoryCursorPosition,
  ): string {
    const active = this.keys.activeKey();
    if (!active) {
      throw new TransformationHistoryCursorUnavailableError('cursor_key');
    }

    // Built field by field, so the key order is always PAYLOAD_KEYS.
    const payload: TransformationHistoryCursorPayload = {
      v: CURSOR_VERSION,
      kid: active.kid,
      snapshotAt: traversal.snapshotAt,
      lastCreatedAt: position.lastCreatedAt,
      lastId: position.lastId,
      query: JSON.parse(
        serializeTransformationHistoryQuery(query),
      ) as unknown[],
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
    query: TransformationHistoryQuery,
    now: Date,
  ): TransformationHistoryCursor {
    if (!this.keys.isReady()) {
      throw new TransformationHistoryCursorUnavailableError('cursor_key');
    }
    if (cursor.length > MAX_CURSOR_LENGTH) {
      throw new TransformationHistoryCursorInvalidError();
    }

    const parts = cursor.split('.');
    if (parts.length !== 2) {
      throw new TransformationHistoryCursorInvalidError();
    }
    const [payloadSegment, signature] = parts;
    const payloadBytes = decodeBase64url(payloadSegment);
    if (!payloadBytes || !HMAC_BASE64URL.test(signature)) {
      throw new TransformationHistoryCursorInvalidError();
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(payloadBytes.toString('utf8'));
    } catch {
      throw new TransformationHistoryCursorInvalidError();
    }

    // The kid is read before the signature is checked: it only picks the
    // key. An unknown kid is a 400, never a search through other keys.
    const kid = (parsed as { kid?: unknown } | null)?.kid;
    const key = typeof kid === 'string' ? this.keys.keyFor(kid) : undefined;
    if (!key || !safeEqual(signature, sign(payloadSegment, key))) {
      throw new TransformationHistoryCursorInvalidError();
    }

    // Signed by us, but still checked: an old or buggy version of the app
    // may have written something else.
    if (!isValidPayload(parsed)) {
      throw new TransformationHistoryCursorInvalidError();
    }

    const issuedAt = Date.parse(parsed.issuedAt);
    const expiresAt = Date.parse(parsed.expiresAt);
    if (
      issuedAt > now.getTime() + MAX_CLOCK_SKEW_MS ||
      expiresAt - issuedAt !== HISTORY_CURSOR_TTL_MS ||
      now.getTime() >= expiresAt
    ) {
      throw new TransformationHistoryCursorInvalidError();
    }

    // Another `limit` or filter means another list: start a new first page.
    if (
      JSON.stringify(parsed.query) !==
      serializeTransformationHistoryQuery(query)
    ) {
      throw new TransformationHistoryCursorInvalidError();
    }

    return {
      snapshotAt: parsed.snapshotAt,
      lastCreatedAt: parsed.lastCreatedAt,
      lastId: parsed.lastId,
      issuedAt: parsed.issuedAt,
      expiresAt: parsed.expiresAt,
    };
  }
}
