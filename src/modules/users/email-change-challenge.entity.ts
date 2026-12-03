import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import {
  EmailChangeChallengeConsumedReason,
  EmailChangeChallengeMethod,
} from './email-change-challenge.types';
import { User } from './user.entity';

/**
 * One pending Self email change (1.5, "Email Challenge and a Valid Session").
 *
 * The partial unique index lets a user have at most one unconsumed
 * challenge. A new one can be created only after the previous one is
 * consumed (as `replaced`), so two parallel requests cannot both leave an
 * active challenge behind.
 *
 * There is no `expires_at`: the challenge expires at `last_sent_at + 10 min`.
 * Storing it would duplicate `last_sent_at` and break BCNF.
 *
 * The challenge does not copy the user's current email, name or status:
 * those are read from `users` by `user_id`.
 */
@Index('IDX_email_change_challenges_user_id_unconsumed', ['userId'], {
  unique: true,
  where: `"consumed_at" IS NULL`,
})
@Entity('email_change_challenges')
export class EmailChangeChallenge {
  /**
   * Returned to the client as `challengeId` and used as the first part of
   * the magic link token `challengeId.secret`.
   */
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  /**
   * The normalized address written to `users.email` after confirmation.
   * Not unique: it is not a reservation. The unique index on `users.email`
   * decides the winner at confirm time.
   */
  @Column({ name: 'new_email', type: 'text' })
  newEmail: string;

  @Column({
    type: 'enum',
    enum: Object.values(EmailChangeChallengeMethod),
    enumName: 'email_change_challenge_method',
  })
  method: EmailChangeChallengeMethod;

  /**
   * HMAC-SHA256 of the OTP code or magic link secret with
   * `EMAIL_CHANGE_HMAC_KEY`. The secret itself is never stored.
   */
  @Column({ name: 'secret_hash', type: 'text' })
  secretHash: string;

  /**
   * When the current secret was sent. The 10-minute TTL and the 60-second
   * resend pause are counted from it; a resend moves it forward.
   */
  @Column({ name: 'last_sent_at', type: 'timestamptz' })
  lastSentAt: Date;

  /**
   * Number of wrong OTP entries. The fifth wrong one consumes the challenge
   * as `attempts_exhausted`. A resend resets it to 0.
   */
  @Column({ type: 'integer', default: 0 })
  attempts: number;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  /**
   * Set together with `consumedAt`. Null while the challenge is active.
   */
  @Column({
    name: 'consumed_reason',
    type: 'enum',
    enum: Object.values(EmailChangeChallengeConsumedReason),
    enumName: 'email_change_challenge_consumed_reason',
    nullable: true,
  })
  consumedReason: EmailChangeChallengeConsumedReason | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
