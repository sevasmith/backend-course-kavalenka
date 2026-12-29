import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';

import { ErasureModule } from '@/core/erasure/erasure.module';
import { MailModule } from '@/core/mail/mail.module';
import { StorageCleanupJob } from '@/core/storage/storage-cleanup-job.entity';
import { StorageModule } from '@/core/storage/storage.module';
import { ThrottlerModule } from '@/core/throttler/throttler.module';
import { LoginChallenge } from '@/modules/auth/login-challenge.entity';
import { RegistrationChallenge } from '@/modules/auth/registration-challenge.entity';
import { RbacModule } from '@/modules/rbac/rbac.module';
import { UserRole } from '@/modules/rbac/user-role.entity';
import { AdminUsersController } from './admin-users.controller';
import { DeletionAcceptanceService } from './deletion-acceptance.service';
import { DeletionAuditLogger } from './deletion-audit';
import { DeletionFinalizationService } from './deletion-finalization.service';
import { DeletionStatusService } from './deletion-status.service';
import { DeletionStatusThrottleGuard } from './deletion-status-throttle.guard';
import { DeletionChallenge } from './deletion-challenge.entity';
import { DeletionChallengeService } from './deletion-challenge.service';
import { DeletionChallengeSendLimiter } from './deletion-challenge-send-limiter';
import { DeletionJob } from './deletion-job.entity';
import { DeletionWorker } from './deletion.worker';
import { EmailChangeChallenge } from './email-change-challenge.entity';
import { EmailChangeChallengeService } from './email-change-challenge.service';
import { EmailChangeAuditLogger } from './email-change-audit';
import { EmailChangeSendLimiter } from './email-change-send-limiter';
import { EmailChangeService } from './email-change.service';
import { PhotoOrphanSweepService } from './photo-orphan-sweep.service';
import { PhotoPipelineService } from './photo-pipeline.service';
import { ProfilePhotoEraser } from './profile-photo.eraser';
import { SelfDeletionService } from './self-deletion.service';
import { User } from './user.entity';
import { UserListCursorCodec } from './user-list-cursor';
import { UserListCursorKeysModule } from './user-list-cursor-keys.module';
import { UserListService } from './user-list.service';
import { UserPhotoService } from './user-photo.service';
import { UsersReadAuditLogger } from './users-read-audit';
import { UsersReadAuditInterceptor } from './users-read-audit.interceptor';
import { UsersListAuditLogger } from './users-list-audit';
import { UsersListAuditInterceptor } from './users-list-audit.interceptor';
import { UsersListThrottleGuard } from './users-list-throttle.guard';
import { UsersReadThrottleGuard } from './users-read-throttle.guard';
import { UsersWriteAuditLogger } from './users-write-audit';
import { UsersWriteAuditInterceptor } from './users-write-audit.interceptor';
import { UsersWriteThrottleGuard } from './users-write-throttle.guard';
import { UsersController } from './users.controller';
import { UsersService } from './users.service';

@Module({
  imports: [
    // The challenges: a profile update consumes the ones it makes stale.
    // Cleanup jobs: a replaced photo's old object is queued for deletion.
    TypeOrmModule.forFeature([
      User,
      EmailChangeChallenge,
      DeletionChallenge,
      DeletionJob,
      LoginChallenge,
      // The final deletion step removes all of the user's challenges (1.6).
      RegistrationChallenge,
      StorageCleanupJob,
      // Deletion acceptance removes the user's roles (1.6).
      UserRole,
    ]),
    // The ownership check ("own data or `users@read_any`") for the routes,
    // and the shared RBAC lock for blocking.
    RbacModule,
    // The photo routes read and write objects through the `StorageAdapter`.
    StorageModule,
    // The shared counter storage for the per-user read, change and email limits.
    ThrottlerModule,
    // Email-change codes and links go to the new address; deletion codes
    // and links to the current one.
    MailModule,
    // The profile-photo eraser registers itself for user deletion (1.6).
    ErasureModule,
    // The cursor key ring of the user list (1.7).
    UserListCursorKeysModule,
  ],
  // `GET /admin/users`: the user list (1.7).
  controllers: [UsersController, AdminUsersController],
  providers: [
    UsersService,
    EmailChangeChallengeService,
    EmailChangeService,
    EmailChangeSendLimiter,
    PhotoPipelineService,
    UserPhotoService,
    // Queues photo objects no profile uses for the cleanup worker.
    PhotoOrphanSweepService,
    // Deletes the profile photo object when the user is deleted (1.6).
    ProfilePhotoEraser,
    // Self deletion: the email challenge before acceptance (1.6).
    DeletionChallengeService,
    // At most 5 deletion emails per user an hour (start and resend).
    DeletionChallengeSendLimiter,
    SelfDeletionService,
    // The shared acceptance step of Self and admin deletion (1.6).
    DeletionAcceptanceService,
    // Reads the job for `GET /users/{userId}/deletion-status` (1.6).
    DeletionStatusService,
    // Runs accepted deletions in the background: erasers, then the final
    // anonymization (1.6).
    DeletionWorker,
    DeletionFinalizationService,
    UsersReadThrottleGuard,
    UsersWriteThrottleGuard,
    DeletionStatusThrottleGuard,
    UsersListThrottleGuard,
    UsersListAuditLogger,
    UsersListAuditInterceptor,
    UsersReadAuditLogger,
    UsersReadAuditInterceptor,
    UsersWriteAuditLogger,
    UsersWriteAuditInterceptor,
    EmailChangeAuditLogger,
    DeletionAuditLogger,
    // The user list (1.7): signed cursors and the keyset page query.
    UserListCursorCodec,
    UserListService,
  ],
  exports: [UsersService],
})
export class UsersModule {}
