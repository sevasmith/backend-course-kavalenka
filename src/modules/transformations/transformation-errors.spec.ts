import {
  ArgumentsHost,
  BadRequestException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { HttpAdapterHost } from '@nestjs/core';

import { AllExceptionsFilter } from '@/core/http/all-exceptions.filter';
import { ErrorCode } from '@/core/http/api-error';
import {
  errorCodeOf,
  TransformationErrors,
  transformerFailure,
} from './transformation-errors';
import { TransformerCrashedError } from './transformation-runner';
import { TransformerErrorCode } from './transformer.types';

describe('transformation errors', () => {
  type Body = { statusCode: number; code: string; message: string };
  const reply = jest.fn<void, [unknown, Body, number]>();
  const host = {
    switchToHttp: () => ({ getResponse: () => ({}) }),
  } as unknown as ArgumentsHost;
  const filter = new AllExceptionsFilter({
    httpAdapter: { reply },
  } as unknown as HttpAdapterHost);

  beforeEach(() => {
    reply.mockReset();
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  /** What the client gets for `error`, through the real exception filter. */
  const sent = (error: unknown) => {
    filter.catch(error, host);
    return reply.mock.calls[0][1];
  };

  describe('the task.md table', () => {
    it.each([
      [TransformationErrors.badRequest('Bad field'), 400, 'bad_request'],
      [
        TransformationErrors.payloadTooLarge('Too big'),
        413,
        'payload_too_large',
      ],
      [TransformationErrors.resultTooLarge(10), 413, 'payload_too_large'],
      [TransformationErrors.tooMuchMemory(), 413, 'payload_too_large'],
      [
        TransformationErrors.unsupportedMediaType('Wrong type'),
        415,
        'unsupported_media_type',
      ],
      [
        TransformationErrors.unsupportedDirection(),
        415,
        'unsupported_media_type',
      ],
      [TransformationErrors.unavailable(), 503, 'service_unavailable'],
      [TransformationErrors.timeout(), 504, 'gateway_timeout'],
    ])('%p → %i %s', (error, statusCode, code) => {
      expect(sent(error)).toMatchObject({ statusCode, code });
    });

    it('keeps the fixed message of a client error', () => {
      expect(sent(TransformationErrors.resultTooLarge(10)).message).toBe(
        'The result must be at most 10 bytes',
      );
    });

    it('answers a 5xx with a neutral message', () => {
      expect(sent(TransformationErrors.timeout()).message).toBe(
        'The operation took too long',
      );
    });
  });

  describe('transformerFailure', () => {
    it.each([
      [TransformerErrorCode.BAD_REQUEST, 400],
      [TransformerErrorCode.PAYLOAD_TOO_LARGE, 413],
      [TransformerErrorCode.UNSUPPORTED_MEDIA_TYPE, 415],
    ])('turns %s into %i with the same code', (code, statusCode) => {
      const error = transformerFailure(code, 10);

      expect(sent(error)).toMatchObject({ statusCode, code });
      // The history saves exactly what the client gets.
      expect(errorCodeOf(error)).toBe(code);
    });
  });

  describe('errorCodeOf', () => {
    it('reads the code chosen with apiError()', () => {
      expect(errorCodeOf(TransformationErrors.timeout())).toBe(
        ErrorCode.GATEWAY_TIMEOUT,
      );
    });

    it('falls back to the default code of the status', () => {
      expect(errorCodeOf(new BadRequestException('x'))).toBe(
        ErrorCode.BAD_REQUEST,
      );
      expect(errorCodeOf(new HttpException('Gone', 503))).toBe(
        ErrorCode.SERVICE_UNAVAILABLE,
      );
    });

    it.each([
      new TransformerCrashedError(),
      new Error('library exploded'),
      'thrown string',
    ])('records %p as internal_error', (error) => {
      expect(errorCodeOf(error)).toBe(ErrorCode.INTERNAL_ERROR);
    });
  });

  it('never sends a crash or library message to the client', () => {
    const body = sent(new Error('libxml: unexpected token at /tmp/abc/input'));

    expect(body).toEqual({
      statusCode: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  });

  it('answers a crashed transformer with a neutral 500', () => {
    expect(sent(new TransformerCrashedError())).toEqual({
      statusCode: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  });
});
