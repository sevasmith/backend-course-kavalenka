import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import {
  StorageCleanupJobReason,
  StorageCleanupJobStatus,
} from './storage-cleanup-job.types';

/**
 * One storage object waiting to be deleted (1.5, "Partial Storage and Mail
 * Failures").
 *
 * A photo operation changes `users.photo_key` and inserts this row in the
 * same transaction, then answers right away. A background worker deletes
 * the object later and retries on failure, so a slow or broken storage never
 * blocks the HTTP response or rolls back the profile.
 *
 * There is no foreign key to `users`: the job describes an object, not a
 * user, and does not copy `users.photo_key`. The old photo must still be
 * deleted even if the user row changes or is anonymized.
 *
 * The partial index serves the worker's query "queued jobs whose time has
 * come". Finished jobs are not in it, so it stays small.
 */
@Index('IDX_storage_cleanup_jobs_queued_next_attempt_at', ['nextAttemptAt'], {
  where: `"status" = 'queued'`,
})
@Entity('storage_cleanup_jobs')
export class StorageCleanupJob {
  /**
   * Written to the ordinary logs instead of the object key.
   */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /**
   * The internal storage key. Unique: one object gets at most one job, so a
   * repeated insert is a conflict instead of a second deletion. Never logged
   * outside the worker and never returned by the API.
   */
  @Column({ name: 'object_key', type: 'text', unique: true })
  objectKey: string;

  @Column({
    type: 'enum',
    enum: Object.values(StorageCleanupJobReason),
    enumName: 'storage_cleanup_job_reason',
  })
  reason: StorageCleanupJobReason;

  @Column({
    type: 'enum',
    enum: Object.values(StorageCleanupJobStatus),
    enumName: 'storage_cleanup_job_status',
    default: StorageCleanupJobStatus.QUEUED,
  })
  status: StorageCleanupJobStatus;

  /**
   * Number of worker runs for this job. After the fifth failure the job
   * moves to `failed`.
   */
  @Column({ type: 'integer', default: 0 })
  attempts: number;

  /**
   * When the worker may run the job next. Equal to the creation time at
   * first, then moved forward by one minute after each failure. Stored, not
   * computed: it depends on when the last failure happened.
   */
  @Column({
    name: 'next_attempt_at',
    type: 'timestamptz',
    default: () => 'now()',
  })
  nextAttemptAt: Date;

  /**
   * Category of the last failure, e.g. `unavailable`. Never a URL, an access
   * key or a storage response body.
   */
  @Column({ name: 'last_error_code', type: 'text', nullable: true })
  lastErrorCode: string | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
