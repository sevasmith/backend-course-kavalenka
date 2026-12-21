import {
  Check,
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { User } from '../users/user.entity';
import {
  TransformationStatus,
  TransformationType,
} from './transformation.types';

/**
 * One transformation attempt in the user's history (2.0, "Model").
 *
 * Only metadata: never the file contents, parsed data, the original file
 * name, temporary paths or library messages (2.0 §1.3.3). The storage
 * fields of saved results come later, with 2.4.
 *
 * Formats are `text`, not an enum: a new pair (2.0 scenario 3) must not
 * need a schema change. The registry decides which formats are valid.
 *
 * `created_at` is the start of the attempt and is set by the service, not
 * by the database: the row is inserted only after the attempt finished,
 * so an insert-time default would record the end instead.
 *
 * The FK is `RESTRICT`: users are anonymized, never hard-deleted, and the
 * transformations eraser (1.6 contract) removes these rows itself.
 *
 * The index serves the history pages (2.3): one user's rows in
 * `created_at DESC, id DESC` order. Postgres reads a B-tree backwards, so
 * an ascending index serves the descending sort too.
 *
 * The `created_at` index serves the retention cleanup (2.3): old rows of
 * all users, oldest first. The first index starts with `user_id`, so it
 * can't answer that without reading the whole table.
 */
@Index('IDX_transformations_user_created_id', ['userId', 'createdAt', 'id'])
@Index('IDX_transformations_created_at', ['createdAt'])
@Check(
  'CHK_transformations_outcome',
  `("status" = 'success' AND "output_size" IS NOT NULL AND "error_code" IS NULL) OR ("status" = 'error' AND "output_size" IS NULL AND "error_code" IS NOT NULL)`,
)
@Check(
  'CHK_transformations_non_negative',
  `"input_size" >= 0 AND ("output_size" IS NULL OR "output_size" >= 0) AND "duration_ms" >= 0`,
)
@Check(
  'CHK_transformations_completed_after_created',
  `"completed_at" >= "created_at"`,
)
@Entity('transformations')
export class Transformation {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  /** Owner of the operation. The email is not copied here (BCNF). */
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'RESTRICT' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({
    type: 'enum',
    enum: Object.values(TransformationType),
    enumName: 'transformation_type',
  })
  type: TransformationType;

  /** The detected source format, e.g. `csv` or `png`. */
  @Column({ name: 'source_format', type: 'text' })
  sourceFormat: string;

  /** The chosen target format. */
  @Column({ name: 'target_format', type: 'text' })
  targetFormat: string;

  @Column({
    type: 'enum',
    enum: Object.values(TransformationStatus),
    enumName: 'transformation_status',
  })
  status: TransformationStatus;

  /**
   * Bytes. `integer` (up to 2 GiB) is enough: inputs are capped at 10 MiB
   * and results at 50 MiB (2.1), and unlike `bigint` the `pg` driver
   * returns it as a number, not a string.
   */
  @Column({ name: 'input_size', type: 'integer' })
  inputSize: number;

  /** Result size on success, otherwise null. */
  @Column({ name: 'output_size', type: 'integer', nullable: true })
  outputSize: number | null;

  @Column({ name: 'duration_ms', type: 'integer' })
  durationMs: number;

  /** Safe error code on error, otherwise null. Never a library message. */
  @Column({ name: 'error_code', type: 'text', nullable: true })
  errorCode: string | null;

  /** Start of the attempt, UTC. */
  @Column({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  /** End of the attempt; set for every recorded attempt. */
  @Column({ name: 'completed_at', type: 'timestamptz' })
  completedAt: Date;
}
