import { Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';

import { UserListCursorKeys } from './user-list-cursor-keys';

/**
 * Readiness check for the user list (1.7): "if the active `kid` is not
 * found, any cursor key is empty or shorter than 32 bytes, or two `kid`s
 * are duplicated, the application does not pass readiness". Without a key
 * the list can't sign or verify a cursor and would answer 503.
 */
@Injectable()
export class UserListCursorKeysHealthIndicator {
  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly keys: UserListCursorKeys,
  ) {}

  isHealthy(key = 'userListCursorKeys') {
    const indicator = this.healthIndicatorService.check(key);

    if (this.keys.isReady()) {
      return indicator.up();
    }
    // The endpoint is public: no key ids or values in the response.
    return indicator.down({ message: 'User list cursor keys are not ready' });
  }
}
