import { Injectable } from '@nestjs/common';

import { REQUIRED_USER_DATA_ERASERS } from './user-data-eraser.types';
import type { UserDataEraser } from './user-data-eraser.types';

/**
 * The erasers of all modules that store user data (1.6, "The Module
 * Cleanup Contract").
 *
 * Each module registers its eraser in `onModuleInit`, so this module knows
 * nothing about users, photos or later modules. The worker asks for the
 * current list on every run instead of storing it in the job: a module
 * added later is called for old jobs too.
 */
@Injectable()
export class UserDataEraserRegistry {
  /** A `Map` keeps insertion order, so `list()` order is stable. */
  private readonly erasers = new Map<string, UserDataEraser>();

  /**
   * Adds a module's eraser. A second eraser with the same name is a bug
   * (two modules claim the same data, or one registers twice), so it fails
   * the startup instead of silently replacing the first one.
   */
  register(eraser: UserDataEraser): void {
    if (this.erasers.has(eraser.name)) {
      throw new Error(
        `User data eraser "${eraser.name}" is already registered`,
      );
    }
    this.erasers.set(eraser.name, eraser);
  }

  /** All erasers, in registration order. The worker calls them in turn. */
  list(): UserDataEraser[] {
    return [...this.erasers.values()];
  }

  /**
   * Names from `required` that no module registered. Empty means the
   * cleanup can remove all user data; otherwise readiness fails.
   */
  missingRequired(
    required: readonly string[] = REQUIRED_USER_DATA_ERASERS,
  ): string[] {
    return required.filter((name) => !this.erasers.has(name));
  }
}
