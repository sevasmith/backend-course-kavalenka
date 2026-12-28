import { Module } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { ThrottlerModule as NestThrottlerModule } from '@nestjs/throttler';

import { ConfigModule } from '@/core/config/config.module';
import { ConfigService } from '@/core/config/config.service';
import { ApiThrottlerGuard } from './api-throttler.guard';
import { PostgresThrottlerStorage } from './postgres-throttler.storage';
import { RateLimitCountersModule } from './rate-limit-counters.module';
import {
  isLoginThrottled,
  isRegistrationThrottled,
  LOGIN_THROTTLER,
  REGISTRATION_THROTTLER,
} from './throttler.decorators';

@Module({
  imports: [
    NestThrottlerModule.forRootAsync({
      imports: [ConfigModule, RateLimitCountersModule],
      inject: [ConfigService, PostgresThrottlerStorage],
      useFactory: (
        config: ConfigService,
        storage: PostgresThrottlerStorage,
      ) => {
        const ttl = Number(config.get('THROTTLE_GLOBAL_TTL'));
        const limit = Number(config.get('THROTTLE_GLOBAL_LIMIT'));

        return {
          // Also what every guard and limiter gets for `ThrottlerStorage`.
          storage,
          throttlers: [
            /**
             * The default limit of every route, except where the login limit
             * replaces it: 10 requests per 10 s would answer 429 long before
             * the 30 per minute that `task.md` allows.
             */
            {
              ttl,
              limit,
              skipIf: isLoginThrottled,
            },
            /**
             * Every named throttler applies to every route, so this one is
             * skipped unless the route has `@RegistrationThrottle()`.
             */
            {
              name: REGISTRATION_THROTTLER,
              ttl: Number(config.get('THROTTLE_REGISTRATION_TTL')),
              limit: Number(config.get('THROTTLE_REGISTRATION_LIMIT')),
              skipIf: (context) => !isRegistrationThrottled(context),
            },
            /** Skipped unless the route has `@LoginThrottle()`. */
            {
              name: LOGIN_THROTTLER,
              ttl: Number(config.get('THROTTLE_LOGIN_TTL')),
              limit: Number(config.get('THROTTLE_LOGIN_LIMIT')),
              skipIf: (context) => !isLoginThrottled(context),
            },
          ],
        };
      },
    }),
  ],
  providers: [
    /**
     * Without a guard the limits above are never checked. The guard counts
     * per IP and per route, in PostgreSQL, and answers with our 429 body.
     */
    { provide: APP_GUARD, useClass: ApiThrottlerGuard },
  ],
  exports: [NestThrottlerModule],
})
export class ThrottlerModule {}
