import { Module } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { ScheduleModule } from '@nestjs/schedule';

import { ConfigModule } from '@/core/config/config.module';
import { DatabaseModule } from '@/core/database/database.module';
import { HealthModule } from '@/core/health/health.module';
import { RequestContextModule } from '@/core/logging/request-context';
import { AllExceptionsFilter } from '@/core/http/all-exceptions.filter';
import { CsrfGuard } from '@/core/http/csrf.guard';
import { ParamFormatGuard } from '@/core/http/param-format.guard';
import { StorageCleanupModule } from '@/core/storage/storage-cleanup.module';
import { ThrottlerModule } from '@/core/throttler/throttler.module';

/**
 *
 * Application modules
 *
 */
import { UsersModule } from '@/modules/users/users.module';
import { AuthModule } from '@/modules/auth/auth.module';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { TransformationsModule } from '@/modules/transformations/transformations.module';
import { TextTransformationsModule } from '@/modules/transformations/text/text-transformations.module';
import { ImageTransformationsModule } from '@/modules/transformations/image/image-transformations.module';
import { TransformationHistoryModule } from '@/modules/transformations/history/transformation-history.module';
import { AccessCheckGuard } from '@/modules/auth/access-check.guard';
import { RbacGuard } from '@/modules/rbac/rbac.guard';

@Module({
  imports: [
    // First: its middleware gives every request an id the logs can read.
    RequestContextModule,
    ConfigModule,
    DatabaseModule,
    HealthModule,
    ThrottlerModule,
    // Runs the `@Interval` jobs, e.g. the storage cleanup worker.
    ScheduleModule.forRoot(),
    StorageCleanupModule,
    AuthModule,
    UsersModule,
    RbacModule,
    TransformationsModule,
    TextTransformationsModule,
    ImageTransformationsModule,
    TransformationHistoryModule,
  ],
  providers: [
    // Registered here, not in `main.ts`, so e2e tests built from `AppModule`
    // get the same error responses.
    { provide: APP_FILTER, useClass: AllExceptionsFilter },
    /**
     * The security chain. Global guards run in the order they are
     * registered, and all of them are listed here, in one module, so the
     * order is explicit and doesn't depend on module import order:
     * 0. the format of path parameters (1.4: `userId` is checked first);
     * 1. who is calling (the access cookie and an `active` user);
     * 2. whether a state change may come from this origin (CSRF);
     * 3. what they may do (RBAC).
     * `useExisting` reuses the instance each module provides with its own
     * dependencies. `CsrfGuard` needs only the global `ConfigService`, so
     * this module creates it with `useClass`, like `ParamFormatGuard`, which
     * needs only `Reflector`.
     */
    { provide: APP_GUARD, useClass: ParamFormatGuard },
    { provide: APP_GUARD, useExisting: AccessCheckGuard },
    { provide: APP_GUARD, useClass: CsrfGuard },
    { provide: APP_GUARD, useExisting: RbacGuard },
  ],
})
export class AppModule {}
