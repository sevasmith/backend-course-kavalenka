import { Injectable, Logger } from '@nestjs/common';

import type { ErrorCode } from '@/core/http/api-error';
import { currentRequestId } from '@/core/logging/request-context';
import {
  TransformationStatus,
  type TransformationType,
} from './transformation.types';

/**
 * One transformation attempt, as the audit log sees it (2.0 §1.5).
 *
 * Only ids, fixed names, numbers and safe codes. The formats are the
 * registered transformer's (`csv`, `json`), never the client's text, so a
 * field value can't fake a log line. There is deliberately no field for the
 * file contents, parsed values, the original name, a temp path, the request
 * or an error: what is not in this type can't be logged by accident.
 */
export interface TransformationAttempt {
  /** The history row; absent when the attempt was not recorded. */
  transformationId?: string;
  userId: string;
  type: TransformationType;
  sourceFormat?: string;
  targetFormat?: string;
  /** Bytes of the upload, once it was read. */
  inputSize?: number;
  /** Bytes of the result, only on success. */
  outputSize?: number;
  /** The result's final width and height in pixels: images, on success. */
  width?: number;
  height?: number;
  result: TransformationStatus;
  /** The `code` the client got, only on error. */
  errorCode?: ErrorCode;
  durationMs: number;
}

/**
 * The transformation audit log: one line per attempt, whatever its outcome,
 * e.g. `transformation.attempt transformationId=... userId=... type=file
 * sourceFormat=csv targetFormat=json inputSize=8 outputSize=19
 * result=success durationMs=12 requestId=...`. An image success also has
 * `width=... height=...` after `outputSize`.
 *
 * Successes are `log`, errors `warn`. Fields that are `undefined` are left
 * out, so a refusal before the library (e.g. 415 for an unknown pair) has
 * no formats and no `transformationId`.
 */
@Injectable()
export class TransformationAuditLogger {
  private readonly logger = new Logger('TransformationAudit');

  attempt(attempt: TransformationAttempt): void {
    const line = formatTransformationAttempt(attempt);
    if (attempt.result === TransformationStatus.SUCCESS) {
      this.logger.log(line);
    } else {
      this.logger.warn(line);
    }
  }
}

/** The fields in a fixed order, then the request id from the context. */
export function formatTransformationAttempt(
  attempt: TransformationAttempt,
): string {
  const fields: Record<string, string | number | undefined> = {
    transformationId: attempt.transformationId,
    userId: attempt.userId,
    type: attempt.type,
    sourceFormat: attempt.sourceFormat,
    targetFormat: attempt.targetFormat,
    inputSize: attempt.inputSize,
    outputSize: attempt.outputSize,
    width: attempt.width,
    height: attempt.height,
    result: attempt.result,
    errorCode: attempt.errorCode,
    durationMs: attempt.durationMs,
    requestId: currentRequestId(),
  };
  const pairs = Object.entries(fields)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => `${key}=${value}`);
  return ['transformation.attempt', ...pairs].join(' ');
}
