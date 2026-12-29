import { Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';

import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import { TransformationHistoryCursorKeys } from './transformation-history-cursor-keys';

/**
 * Readiness check for the transformation history (2.3), the same rule as
 * the user list's (1.7): without a valid active key the history can't sign
 * or verify a cursor and would answer 503, so the app is not ready.
 */
@Injectable()
export class TransformationHistoryCursorKeysHealthIndicator {
  private readonly logger = new Logger('TransformationHistoryAudit');
  /** The last result, so a failure is logged once, not on every probe. */
  private wasReady: boolean | undefined;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly keys: TransformationHistoryCursorKeys,
  ) {}

  isHealthy(key = 'transformationHistoryCursorKeys') {
    const indicator = this.healthIndicatorService.check(key);

    const ready = this.keys.isReady();
    if (!ready && this.wasReady !== false) {
      // Logged when the failure starts, not on every probe; no key ids or
      // lengths.
      this.logger.error(
        formatAuditEvent('transformations.history.cursor_keys_not_ready', {
          requestId: currentRequestId(),
        }),
      );
    }
    this.wasReady = ready;

    if (ready) {
      return indicator.up();
    }
    // The endpoint is public: no key ids or values in the response.
    return indicator.down({
      message: 'Transformation history cursor keys are not ready',
    });
  }
}
