import { Module } from '@nestjs/common';
import { TerminusModule } from '@nestjs/terminus';

import { UserDataEraserRegistry } from './user-data-eraser.registry';
import { UserDataErasersHealthIndicator } from './user-data-erasers.health';

/**
 * The shared eraser registry (1.6). A module that stores user data imports
 * this module and registers its eraser; the health check and the deletion
 * worker read the registry. Nest creates one instance of a module, so all
 * importers share the same registry.
 */
@Module({
  imports: [TerminusModule],
  providers: [UserDataEraserRegistry, UserDataErasersHealthIndicator],
  exports: [UserDataEraserRegistry, UserDataErasersHealthIndicator],
})
export class ErasureModule {}
