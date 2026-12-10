import { Injectable, OnModuleInit } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  TRANSFORMATIONS_ERASER,
} from '@/core/erasure/user-data-eraser.types';
import type {
  ErasureResult,
  UserDataEraser,
} from '@/core/erasure/user-data-eraser.types';
import { Transformation } from './transformation.entity';

/**
 * Deletes a user's transformation data when the user is deleted (2.0,
 * "User Deletion"; 1.6, "The Module Cleanup Contract").
 *
 * Order matters: saved objects first, then the history rows. The rows are
 * the only record of which objects exist, so deleting them first and then
 * failing on an object would leave a file no retry could find.
 *
 * Idempotent: deleting zero rows (no history, or an earlier run already
 * removed it) is still `succeeded`.
 */
@Injectable()
export class TransformationsEraser implements UserDataEraser, OnModuleInit {
  readonly name = TRANSFORMATIONS_ERASER;

  constructor(
    @InjectRepository(Transformation)
    private readonly transformationsRepository: Repository<Transformation>,
    private readonly registry: UserDataEraserRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  /**
   * The contract also passes `deletionJobId`; this eraser does not need it.
   * Nothing is logged here: the worker logs the result code, and the user
   * id must never reach a log from an eraser.
   */
  async eraseUserData(userId: string): Promise<ErasureResult> {
    const objects = await this.eraseSavedObjects();
    if (objects.outcome !== 'succeeded') {
      return objects;
    }

    try {
      await this.transformationsRepository.delete({ userId });
    } catch {
      // The driver error may contain the SQL and the user id: drop it.
      return {
        outcome: 'retryable_failure',
        code: ErasureFailureCode.DATABASE_UNAVAILABLE,
      };
    }
    return { outcome: 'succeeded' };
  }

  /**
   * Step 1: delete the user's saved results from storage.
   *
   * 2.0 has no saved results yet: `save=true` and the storage columns
   * (`stored_file_key`, ...) come with 2.4 (plan 2.0, Note 4). 2.4 fills
   * this in: read the user's stored keys, call `StorageAdapter.delete()`
   * for each, treat `not_found` as deleted and `unavailable` as
   * `retryable_failure` / `storage_unavailable`. It then takes `userId`.
   */
  private eraseSavedObjects(): Promise<ErasureResult> {
    return Promise.resolve({ outcome: 'succeeded' });
  }
}
