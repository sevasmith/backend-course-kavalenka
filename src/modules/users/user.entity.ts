import {
  Check,
  Column,
  CreateDateColumn,
  Entity,
  Index,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';

import { UserStatus } from './user.types';

/**
 * `display_name` is trimmed and NFC-normalized by the app on write (1.5);
 * the database only guards the final shape: 1-80 code points
 * (`char_length` counts code points) and no C0/C1 control characters.
 * U+0000 needs no rule: Postgres `text` cannot store it at all.
 *
 * `photo_key` is an opaque storage key, never a URL. The public
 * `photoUrl` is built from config, so it is not stored here.
 *
 * A `deleted` user is anonymized (1.6): no password hash, no name, no photo.
 * `password_hash` is null exactly when `status = deleted`, so only a deleted
 * user can lack a hash and no deleted user keeps one.
 *
 * The `users_list_*` indexes serve the user list (1.7): keyset pages over
 * `(created_at, id)` / `(id, created_at)`, optionally filtered by `status`,
 * and literal prefix search on `email` and the normalized `display_name`.
 * `users_list_search_trgm_idx` serves the substring `search`, which a prefix
 * index can't; why it exists is in its migration (1798470545000).
 * The last three use operator classes and an expression, which TypeORM
 * cannot describe, so they live only in the migrations; `synchronize: false`
 * keeps `migration:generate` from dropping them.
 */
@Index('users_list_created_id_idx', ['createdAt', 'id'])
@Index('users_list_status_created_id_idx', ['status', 'createdAt', 'id'])
@Index('users_list_status_id_created_idx', ['status', 'id', 'createdAt'])
@Index('users_list_email_prefix_idx', { synchronize: false })
@Index('users_list_name_prefix_idx', { synchronize: false })
@Index('users_list_search_trgm_idx', { synchronize: false })
@Check(
  'CHK_users_deleted_state',
  `("status" = 'deleted') = ("password_hash" IS NULL) AND ("status" <> 'deleted' OR ("display_name" IS NULL AND "photo_key" IS NULL))`,
)
@Check(
  'CHK_users_display_name',
  `"display_name" IS NULL OR (char_length("display_name") BETWEEN 1 AND 80 AND "display_name" !~ '[\\u0001-\\u001f\\u007f-\\u009f]')`,
)
@Entity('users')
export class User {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ type: 'text', unique: true })
  email: string;

  @Column({ name: 'password_hash', type: 'text', nullable: true })
  passwordHash: string | null;

  @Column({ name: 'display_name', type: 'text', nullable: true })
  displayName: string | null;

  @Column({ name: 'photo_key', type: 'text', nullable: true, unique: true })
  photoKey: string | null;

  @Column({
    type: 'enum',
    enum: UserStatus,
    enumName: 'user_status',
    default: UserStatus.PENDING,
  })
  status: UserStatus;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
