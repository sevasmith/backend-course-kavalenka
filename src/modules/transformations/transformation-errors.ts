import {
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  PayloadTooLargeException,
  ServiceUnavailableException,
  UnauthorizedException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';

import {
  apiError,
  defaultErrorCode,
  ErrorCode,
  isErrorCode,
} from '@/core/http/api-error';
import { INVALID_SESSION_MESSAGE } from '@/modules/auth/auth.types';
import { TransformerErrorCode } from './transformer.types';

/**
 * Every error a convert route answers with (2.0 §1.4, task 10), in one
 * place, so the whole table can be read and tested at once. The download
 * routes (2.4) have their own: see `TransformationDownloadService`.
 *
 * | Status | `code`                   | Thrown by                                      |
 * | ------ | ------------------------ | ---------------------------------------------- |
 * | 400    | `bad_request`            | upload reader, the operation's checks, a transformer's `bad_request` |
 * | 401    | `invalid_session`        | `AccessCheckGuard`, before the body is read; history write, if the user stopped being `active` meanwhile |
 * | 403    | `csrf_rejected`          | `CsrfGuard`, before the body is read           |
 * | 403    | `permission_denied`      | `RbacGuard`, before the body is read           |
 * | 413    | `payload_too_large`      | upload reader (input), runner/temp area (result), runner (heap limit) |
 * | 415    | `unsupported_media_type` | upload reader, registry, a transformer's `unsupported_media_type` |
 * | 503    | `service_unavailable`    | temp area, history write, a library that can't load, too many waiting jobs, app shutting down |
 * | 504    | `gateway_timeout`        | runner                                         |
 * | 500    | `internal_error`         | a crashed transformer or a bug (Note 5)        |
 *
 * Apart from that late 401, the 401 and 403 rows come from the global guards in `AppModule`; they run
 * before the handler, and the multipart body is read only in the handler,
 * so a refused request is never parsed.
 *
 * The messages are fixed texts written here. A library message, a stack or
 * a temporary path never goes into one, and `AllExceptionsFilter` replaces
 * the message of every 5xx with a neutral text anyway.
 */
export const TransformationErrors = {
  badRequest(message: string): BadRequestException {
    return new BadRequestException(apiError(ErrorCode.BAD_REQUEST, message));
  },

  /** The same answer as `AccessCheckGuard` gives. */
  invalidSession(): UnauthorizedException {
    return new UnauthorizedException(
      apiError(ErrorCode.INVALID_SESSION, INVALID_SESSION_MESSAGE),
    );
  },

  payloadTooLarge(message: string): PayloadTooLargeException {
    return new PayloadTooLargeException(
      apiError(ErrorCode.PAYLOAD_TOO_LARGE, message),
    );
  },

  /** The result is over the operation's limit. */
  resultTooLarge(maxBytes: number): PayloadTooLargeException {
    return TransformationErrors.payloadTooLarge(
      `The result must be at most ${maxBytes} bytes`,
    );
  },

  /** The file reached the heap limit of its process. */
  tooMuchMemory(): PayloadTooLargeException {
    return TransformationErrors.payloadTooLarge(
      'The file needs too much memory to convert: send a smaller or simpler file',
    );
  },

  unsupportedMediaType(message: string): UnsupportedMediaTypeException {
    return new UnsupportedMediaTypeException(
      apiError(ErrorCode.UNSUPPORTED_MEDIA_TYPE, message),
    );
  },

  /** No transformer for the pair, or the pair is of the other type. */
  unsupportedDirection(): UnsupportedMediaTypeException {
    return TransformationErrors.unsupportedMediaType(
      'This transformation direction is not supported',
    );
  },

  /**
   * The temporary area, the history, the runner (too many waiting jobs) or
   * a transformer's library (e.g. `sharp` failed to load) can't serve now.
   */
  unavailable(): ServiceUnavailableException {
    return new ServiceUnavailableException(
      apiError(
        ErrorCode.SERVICE_UNAVAILABLE,
        'The transformation service is temporarily unavailable',
      ),
    );
  },

  timeout(): GatewayTimeoutException {
    return new GatewayTimeoutException(
      apiError(
        ErrorCode.GATEWAY_TIMEOUT,
        'The transformation did not finish in time',
      ),
    );
  },
} as const;

/** A transformer's expected failure (its safe code) as the client's error. */
export function transformerFailure(
  code: TransformerErrorCode,
  maxOutputBytes: number,
): HttpException {
  switch (code) {
    case TransformerErrorCode.BAD_REQUEST:
      return TransformationErrors.badRequest(
        'The file is corrupted or invalid',
      );
    case TransformerErrorCode.PAYLOAD_TOO_LARGE:
      return TransformationErrors.resultTooLarge(maxOutputBytes);
    case TransformerErrorCode.UNSUPPORTED_MEDIA_TYPE:
      return TransformationErrors.unsupportedMediaType(
        'The file content does not match its format',
      );
  }
}

/**
 * The code saved in `transformations.error_code` for a failed attempt: the
 * same `task.md` code the client gets, never a message. Anything that is
 * not an `HttpException` is a crash or a bug → `internal_error` (500).
 */
export function errorCodeOf(error: unknown): ErrorCode {
  if (!(error instanceof HttpException)) {
    return ErrorCode.INTERNAL_ERROR;
  }
  const response = error.getResponse();
  const code =
    typeof response === 'object' && response !== null
      ? (response as { code?: unknown }).code
      : undefined;
  return isErrorCode(code) ? code : defaultErrorCode(error.getStatus());
}
