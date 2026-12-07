import { Injectable } from '@nestjs/common';
import { HealthIndicatorService } from '@nestjs/terminus';

import { UserDataEraserRegistry } from './user-data-eraser.registry';

/**
 * Readiness check for user deletion (1.6: "Readiness does not pass if a
 * module stores user data without an eraser"). Without it the worker would
 * finish a deletion and leave that module's data behind.
 */
@Injectable()
export class UserDataErasersHealthIndicator {
  constructor(
    private readonly healthIndicatorService: HealthIndicatorService,
    private readonly registry: UserDataEraserRegistry,
  ) {}

  isHealthy(key = 'erasers') {
    const indicator = this.healthIndicatorService.check(key);

    if (this.registry.missingRequired().length === 0) {
      return indicator.up();
    }
    // The endpoint is public: no module names in the response.
    return indicator.down({ message: 'User data erasers are not ready' });
  }
}
