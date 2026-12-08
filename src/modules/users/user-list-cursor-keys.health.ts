import { Injectable, Logger } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';

import { currentRequestId } from '@/core/logging/request-context';
import { formatAuditEvent } from '@/modules/rbac/rbac-audit.logger';
import { UserListCursorKeys } from './user-list-cursor-keys';

/**
 * Readiness check for the user list (1.7): "if the active `kid` is not
 * found, any cursor key is empty or shorter than 32 bytes, or two `kid`s
 * are duplicated, the application does not pass readiness". Without a key
 * the list can't sign or verify a cursor and would answer 503.
 */
@Injectable()
export class UserListCursorKeysHealthIndicator {
  private readonly logger = new Logger('UsersListAudit');
  /** The last result, so a failure is logged once, not on every probe. */
  private wasReady: boolean | undefined;

  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly keys: UserListCursorKeys,
  ) {}

  isHealthy(key = 'userListCursorKeys') {
    const indicator = this.healthIndicatorService.check(key);

    const ready = this.keys.isReady();
    if (!ready && this.wasReady !== false) {
      // Theory 1.7 §1.5: a readiness failure due to the cursor key. Logged
      // when it starts, not on every probe; no key ids or lengths.
      this.logger.error(
        formatAuditEvent('users.list.cursor_keys_not_ready', {
          requestId: currentRequestId(),
        }),
      );
    }
    this.wasReady = ready;

    if (ready) {
      return indicator.up();
    }
    // The endpoint is public: no key ids or values in the response.
    return indicator.down({ message: 'User list cursor keys are not ready' });
  }
}
