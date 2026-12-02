import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { MailModule } from '@/core/mail/mail.module';
import { StorageModule } from '@/core/storage/storage.module';
import { ThrottlerModule } from '@/core/throttler/throttler.module';
import { LoginChallenge } from '@/modules/auth/login-challenge.entity';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import { EmailChangeService } from './email-change.service';
import { User } from './user.entity';
import { UsersReadAuditLogger } from './users-read-audit';
import { UsersReadAuditInterceptor } from './users-read-audit.interceptor';
import { UsersReadThrottleGuard } from './users-read-throttle.guard';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    // The challenges: a profile update consumes the ones it makes stale.
    TypeOrmModule.forFeature([User, EmailChangeChallenge, LoginChallenge]),
    // The ownership check ("own data or `users@read_any`") for the routes,
    // and the shared RBAC lock for blocking.
    RbacModule,
    // The photo route reads objects through the `StorageAdapter`.
    StorageModule,
    // The shared counter storage for the per-user read limits.
    ThrottlerModule,
    // Email-change codes and links go to the new address.
    MailModule,
  ],
  controllers: [UsersController],
  providers: [
    UsersService,
    EmailChangeChallengeService,
    EmailChangeService,
    UsersReadThrottleGuard,
    UsersReadAuditLogger,
    UsersReadAuditInterceptor,
  ],
  exports: [UsersService],
})
export class UsersModule {}
