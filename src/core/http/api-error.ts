import { HttpStatus } from '@nestjs/common';

/** The error codes from the `task.md` table "Standardization of HTTP Responses and Error Codes". */
export const ErrorCode = {
  BAD_REQUEST: 'bad_request',
  /**
   * Not in `task.md` (theory 1.7 §1.3.2): a user-list cursor that is
   * corrupted, expired, tampered with or made for another query. One code
   * for every cause, so the client can't tell which check failed.
   */
  INVALID_CURSOR: 'invalid_cursor',
  INVALID_SESSION: 'invalid_session',
  INVALID_CREDENTIALS: 'invalid_credentials',
  PERMISSION_DENIED: 'permission_denied',
  OWNERSHIP_DENIED: 'ownership_denied',
  /**
   * Not in `task.md` (theory 1.6 §1.3.3): an admin deleting their own
   * account through `DELETE /users/{userId}` instead of the email challenge.
   */
  SELF_CONFIRMATION_REQUIRED: 'self_confirmation_required',
  CSRF_REJECTED: 'csrf_rejected',
  NOT_FOUND: 'not_found',
  CONFLICT: 'conflict',
  /**
   * Not in `task.md` (theory 2.4 §1.3.2): the saved transformation result
   * is still `pending`. A 409 the client can solve by trying again later.
   */
  FILE_NOT_READY: 'file_not_ready',
  PAYLOAD_TOO_LARGE: 'payload_too_large',
  UNSUPPORTED_MEDIA_TYPE: 'unsupported_media_type',
  RATE_LIMIT_EXCEEDED: 'rate_limit_exceeded',
  AUTHORIZATION_UNAVAILABLE: 'authorization_unavailable',
  SERVICE_UNAVAILABLE: 'service_unavailable',
  GATEWAY_TIMEOUT: 'gateway_timeout',
  /** Not in `task.md`: an unexpected error (a bug), always a neutral 500. */
  INTERNAL_ERROR: 'internal_error',
} as const;

export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

/**
 * Extra fields a few errors add to the body, e.g. `retryAfterSeconds` of a
 * 429, or the attempt fields of a login 503 after an SMTP failure. Only safe,
 * chosen values: never a secret, token or infrastructure detail.
 */
export type ErrorDetails = Record<string, string | number | boolean>;

/** The body of every error response. */
export interface ErrorResponseBody {
  statusCode: number;
  code: ErrorCode;
  /** An array only for DTO validation errors (one entry per failed rule). */
  message: string | string[];
}

/** What the exception filter sends: the common fields plus any details. */
export type ErrorResponseBodyWithDetails = ErrorResponseBody &
  Record<string, unknown>;

/**
 * The code used when the thrown exception doesn't choose one. A status with
 * several codes in `task.md` (401, 403, 503) gets the most common one; the
 * others are chosen explicitly with `apiError()`.
 */
const DEFAULT_CODES: Partial<Record<number, ErrorCode>> = {
  [HttpStatus.BAD_REQUEST]: ErrorCode.BAD_REQUEST,
  [HttpStatus.UNAUTHORIZED]: ErrorCode.INVALID_SESSION,
  [HttpStatus.FORBIDDEN]: ErrorCode.PERMISSION_DENIED,
  [HttpStatus.NOT_FOUND]: ErrorCode.NOT_FOUND,
  [HttpStatus.CONFLICT]: ErrorCode.CONFLICT,
  [HttpStatus.PAYLOAD_TOO_LARGE]: ErrorCode.PAYLOAD_TOO_LARGE,
  [HttpStatus.UNSUPPORTED_MEDIA_TYPE]: ErrorCode.UNSUPPORTED_MEDIA_TYPE,
  [HttpStatus.TOO_MANY_REQUESTS]: ErrorCode.RATE_LIMIT_EXCEEDED,
  [HttpStatus.SERVICE_UNAVAILABLE]: ErrorCode.SERVICE_UNAVAILABLE,
  [HttpStatus.GATEWAY_TIMEOUT]: ErrorCode.GATEWAY_TIMEOUT,
};

export function defaultErrorCode(status: number): ErrorCode {
  return (
    DEFAULT_CODES[status] ??
    (status >= 500 ? ErrorCode.INTERNAL_ERROR : ErrorCode.BAD_REQUEST)
  );
}

/**
 * The response object for a Nest exception that needs a non-default code:
 * `new ServiceUnavailableException(apiError(ErrorCode.AUTHORIZATION_UNAVAILABLE, '...'))`.
 * The exception keeps its class, so `instanceof` checks still work.
 *
 * `details` are copied into the response body next to `code` and `message`
 * (also for a 5xx, whose message is replaced with a neutral one).
 */
export function apiError(
  code: ErrorCode,
  message: string,
  details?: ErrorDetails,
): { code: ErrorCode; message: string; details?: ErrorDetails } {
  return details ? { code, message, details } : { code, message };
}

export function isErrorCode(value: unknown): value is ErrorCode {
  return (Object.values(ErrorCode) as unknown[]).includes(value);
}
