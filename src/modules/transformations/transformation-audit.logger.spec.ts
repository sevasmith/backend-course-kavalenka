import { Logger } from '@nestjs/common';

import * as requestContext from '@/core/logging/request-context';
import {
  formatTransformationAttempt,
  TransformationAuditLogger,
} from './transformation-audit.logger';

describe('TransformationAuditLogger', () => {
  afterEach(() => jest.restoreAllMocks());

  it('writes the fields in a fixed order, with the request id', () => {
    jest.spyOn(requestContext, 'currentRequestId').mockReturnValue('req-1');

    expect(
      formatTransformationAttempt({
        transformationId: 't-1',
        userId: 'u-1',
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        inputSize: 8,
        outputSize: 19,
        result: 'success',
        durationMs: 12,
      }),
    ).toBe(
      'transformation.attempt transformationId=t-1 userId=u-1 type=file ' +
        'sourceFormat=csv targetFormat=json inputSize=8 outputSize=19 ' +
        'result=success durationMs=12 requestId=req-1',
    );
  });

  it('writes the final size of an image after the output size', () => {
    jest.spyOn(requestContext, 'currentRequestId').mockReturnValue(undefined);

    expect(
      formatTransformationAttempt({
        transformationId: 't-1',
        userId: 'u-1',
        type: 'image',
        sourceFormat: 'svg',
        targetFormat: 'png',
        inputSize: 120,
        outputSize: 340,
        width: 1024,
        height: 768,
        result: 'success',
        durationMs: 40,
      }),
    ).toBe(
      'transformation.attempt transformationId=t-1 userId=u-1 type=image ' +
        'sourceFormat=svg targetFormat=png inputSize=120 outputSize=340 ' +
        'width=1024 height=768 result=success durationMs=40',
    );
  });

  it('leaves out the fields that are unknown', () => {
    jest.spyOn(requestContext, 'currentRequestId').mockReturnValue(undefined);

    expect(
      formatTransformationAttempt({
        userId: 'u-1',
        type: 'image',
        result: 'error',
        errorCode: 'bad_request',
        durationMs: 3,
      }),
    ).toBe(
      'transformation.attempt userId=u-1 type=image result=error ' +
        'errorCode=bad_request durationMs=3',
    );
  });

  it('logs a success as log and an error as warn', () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation();
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const audit = new TransformationAuditLogger();
    const base = { userId: 'u-1', type: 'file', durationMs: 1 } as const;

    audit.attempt({ ...base, result: 'success' });
    audit.attempt({ ...base, result: 'error', errorCode: 'gateway_timeout' });

    expect(log).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('errorCode=gateway_timeout'),
    );
  });
});
