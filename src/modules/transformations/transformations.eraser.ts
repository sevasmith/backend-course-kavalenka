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
import {
  REMOVABLE_COLUMNS,
  TransformationRemover,
} from './transformation-remover';
import type { RemovableTransformation } from './transformation-remover';
import { Transformation } from './transformation.entity';

/** Rows deleted per batch, so a long history is never loaded at once. */
export const ERASER_BATCH_SIZE = 100;

/**
 * Deletes a user's transformation data when the user is deleted (2.0,
 * "User Deletion"; 1.6, "The Module Cleanup Contract").
 *
 * Order matters: saved results first, both the stored objects and the
 * copies still waiting to be saved, then the history rows (see
 * `TransformationRemover`).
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
    private readonly remover: TransformationRemover,
    private readonly registry: UserDataEraserRegistry,
  ) {}

  onModuleInit(): void {
    this.registry.register(this);
  }

  /**
   * The contract also passes `deletionJobId`; this eraser does not need it.
   * Nothing is logged here: the worker logs the result code. The remover
   * writes an audit line per saved file (2.4), but for `user_deletion`
   * without the user id, which must never reach a log from an eraser.
   *
   * Batches until no row is left. That also picks up a row whose save has
   * just finished. No new rows appear: `TransformationService` adds one
   * only while the user is `active`.
   */
  async eraseUserData(userId: string): Promise<ErasureResult> {
    try {
      for (;;) {
        const rows = await this.selectBatch(userId);
        if (rows.length === 0) {
          return { outcome: 'succeeded' };
        }
        if (!(await this.remover.deleteSavedObjects(rows, 'user_deletion'))) {
          // Keep the rows: they still point at the objects.
          return {
            outcome: 'retryable_failure',
            code: ErasureFailureCode.STORAGE_UNAVAILABLE,
          };
        }
        await this.remover.deleteRows(rows);
      }
    } catch {
      // The driver error may contain the SQL and the user id: drop it.
      return {
        outcome: 'retryable_failure',
        code: ErasureFailureCode.DATABASE_UNAVAILABLE,
      };
    }
  }

  private selectBatch(userId: string): Promise<RemovableTransformation[]> {
    return this.transformationsRepository.query<RemovableTransformation[]>(
      `SELECT ${REMOVABLE_COLUMNS} FROM transformations
       WHERE user_id = $1
       LIMIT $2`,
      [userId, ERASER_BATCH_SIZE],
    );
  }
}
