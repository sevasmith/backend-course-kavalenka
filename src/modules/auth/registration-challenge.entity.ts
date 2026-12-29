import {
  Column,
  Entity,
  Index,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';

import { User } from '../users/user.entity';
import {
  RegistrationChallengeConsumedReason,
  RegistrationChallengeMethod,
} from './registration-challenge.types';

/**
 * The index is from when a magic link attempt was found by the HMAC of its
 * token. Now both methods find the attempt by id, so no query needs it; it
 * only guards that two magic links never share a secret. Partial, because two
 * OTP attempts can have the same 6-digit code and therefore the same HMAC.
 */
@Index('IDX_registration_challenges_magic_link_secret_hash', ['secretHash'], {
  unique: true,
  where: `"method" = 'magic_link'`,
})
@Entity('registration_challenges')
export class RegistrationChallenge {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index()
  @Column({ name: 'user_id', type: 'uuid' })
  userId: string;

  @ManyToOne(() => User, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'user_id' })
  user: User;

  @Column({
    type: 'enum',
    enum: Object.values(RegistrationChallengeMethod),
    enumName: 'registration_challenge_method',
  })
  method: RegistrationChallengeMethod;

  /**
   * HMAC-SHA256 of the OTP code or magic link secret. The secret itself is never stored.
   */
  @Column({ name: 'secret_hash', type: 'text' })
  secretHash: string;

  @Column({ name: 'expires_at', type: 'timestamptz' })
  expiresAt: Date;

  /**
   * Number of incorrect code entries. The attempt is consumed after the fifth one.
   */
  @Column({ type: 'integer', default: 0 })
  attempts: number;

  @Column({ name: 'last_sent_at', type: 'timestamptz' })
  lastSentAt: Date;

  @Column({ name: 'consumed_at', type: 'timestamptz', nullable: true })
  consumedAt: Date | null;

  /**
   * Set together with `consumedAt`. Null while the attempt is active.
   */
  @Column({
    name: 'consumed_reason',
    type: 'enum',
    enum: Object.values(RegistrationChallengeConsumedReason),
    enumName: 'registration_challenge_consumed_reason',
    nullable: true,
  })
  consumedReason: RegistrationChallengeConsumedReason | null;
}
