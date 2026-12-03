import { Inject, Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  PROFILE_PHOTO_ERASER,
} from '@/core/erasure/user-data-eraser.types';
import type {
  ErasureResult,
  UserDataEraser,
} from '@/core/erasure/user-data-eraser.types';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { User } from './user.entity';

/**
 * Deletes the profile photo object of a user being deleted (1.6, "The
 * Module Cleanup Contract").
 *
 * It only deletes the object in storage. `users.photo_key` stays as it is:
 * the final anonymization rechecks that the photo is gone and clears the
 * key together with the other PII in one transaction. So a retry after a
 * lost response finds the same key, deletes again, gets `not_found` and
 * still returns `succeeded`.
 *
 * Old photos of the user (replaced or removed earlier) are not its job:
 * they are already queued in `storage_cleanup_jobs` (1.5).
 */
@Injectable()
export class ProfilePhotoEraser implements UserDataEraser, OnModuleInit {
  readonly name = PROFILE_PHOTO_ERASER;

  constructor(
    @InjectRepository(User)
    private readonly usersRepository: Repository<User>,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly registry: UserDataEraserRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  /**
   * The contract also passes `deletionJobId`; this eraser needs only the
   * user, so it leaves the second parameter out. Nothing is logged here: the worker logs the result code, and
   * the key or the user id must never reach a log.
   */
  async eraseUserData(userId: string): Promise<ErasureResult> {
    let photoKey: string | null;
    try {
      const user = await this.usersRepository.findOne({
        where: { id: userId },
        select: { id: true, photoKey: true },
      });
      // No row or no photo: nothing to delete, which counts as success.
      photoKey = user?.photoKey ?? null;
    } catch {
      return {
        outcome: 'retryable_failure',
        code: ErasureFailureCode.DATABASE_UNAVAILABLE,
      };
    }

    if (!photoKey) {
      return { outcome: 'succeeded' };
    }

    try {
      const result = await this.storage.delete(photoKey);
      // `found`: deleted now; `not_found`: already gone (an earlier run).
      if (result.status !== 'unavailable') {
        return { outcome: 'succeeded' };
      }
    } catch {
      // Adapters return `unavailable` instead of throwing, but a bug in one
      // must not escape as an exception with a key in its message.
    }
    // The adapter reports disk, network and credential problems all as
    // `unavailable`, so a permanent failure can't be told apart: retry, and
    // the worker's attempt limit turns a lasting problem into `failed`.
    return {
      outcome: 'retryable_failure',
      code: ErasureFailureCode.STORAGE_UNAVAILABLE,
    };
  }
}
