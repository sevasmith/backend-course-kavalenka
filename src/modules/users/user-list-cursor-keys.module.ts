import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { UserListCursorKeys } from './user-list-cursor-keys';
import { UserListCursorKeysHealthIndicator } from './user-list-cursor-keys.health';

/**
 * The user-list cursor key ring and its readiness check (1.7). A module of
 * its own, so the health check doesn't have to import the whole
 * `UsersModule` (database, storage, mail) just to read the keys.
 */
@Module({
  // Provides `HealthIndicatorService` for the readiness indicator.
  imports: [TerminusModule],
  providers: [UserListCursorKeys, UserListCursorKeysHealthIndicator],
  exports: [UserListCursorKeys, UserListCursorKeysHealthIndicator],
})
export class UserListCursorKeysModule {}
