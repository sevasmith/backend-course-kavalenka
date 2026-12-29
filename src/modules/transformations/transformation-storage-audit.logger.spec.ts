import { Logger } from '@nestjs/common';

import * as requestContext from '@/core/logging/request-context';
import {
  TransformationStorageAuditLogger,
  type TransformationStorageAuditEvent,
} from './transformation-storage-audit.logger';

describe('TransformationStorageAuditLogger', () => {
  /** `level line` of everything logged. */
  let lines: string[];
  const audit = new TransformationStorageAuditLogger();

  beforeEach(() => {
    lines = [];
    for (const level of ['log', 'warn', 'error'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation(
          (line: unknown) => void lines.push(`${level} ${String(line)}`),
        );
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const deletion = {
    action: 'delete',
    userId: 'u-1',
    transformationId: 't-1',
    size: 19,
    result: 'success',
    durationMs: 3,
  } as const;

  it('writes an admin download with the actor, the owner and the request id', () => {
    jest.spyOn(requestContext, 'currentRequestId').mockReturnValue('req-1');

    audit.record({
      action: 'download',
      scope: 'admin',
      actorUserId: 'a-1',
      userId: 'u-1',
      transformationId: 't-1',
      size: 19,
      result: 'success',
      durationMs: 12,
    });

    expect(lines).toEqual([
      'log transformation.storage action=download scope=admin actorUserId=a-1 ' +
        'userId=u-1 transformationId=t-1 size=19 result=success ' +
        'durationMs=12 requestId=req-1',
    ]);
  });

  it('writes the owner of a file deleted by a retention', () => {
    audit.record({ ...deletion, cause: 'file_retention' });

    expect(lines).toEqual([
      'log transformation.storage action=delete cause=file_retention ' +
        'userId=u-1 transformationId=t-1 size=19 result=success durationMs=3',
    ]);
  });

  it('never writes the user id of a user deletion (1.6 §1.5)', () => {
    audit.record({ ...deletion, cause: 'user_deletion' });

    expect(lines).toEqual([
      'log transformation.storage action=delete cause=user_deletion ' +
        'transformationId=t-1 size=19 result=success durationMs=3',
    ]);
  });

  it.each([
    ['success', 'log'],
    ['refused', 'warn'],
    ['aborted', 'warn'],
    ['error', 'error'],
  ] as const)('logs %s at the level %s', (result, level) => {
    audit.record({ action: 'download', scope: 'self', userId: 'u-1', result });

    expect(lines[0].split(' ')[0]).toBe(level);
  });

  it('writes only known fields, whatever else the event carries', () => {
    const secret = 'transformations/0123456789abcdef0123456789abcdef';
    audit.record({
      ...deletion,
      cause: 'file_retention',
      key: secret,
      originalName: secret,
    } as TransformationStorageAuditEvent);

    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain(secret);
  });
});
