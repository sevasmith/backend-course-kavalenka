import {
  ConflictException,
  Injectable,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { User } from './user.entity';
import { Repository } from 'typeorm';
import { isUniqueViolation } from '@/core/database/pg-errors';
import { apiError, ErrorCode } from '@/core/http/api-error';
import { CreateUserData, UserStatus } from './user.types';
import { UserProfileSource } from './dto/user-profile.dto';

/** What the photo route needs to decide: no email, name or timestamps. */
export type UserPhotoRef = Pick<User, 'id' | 'status' | 'photoKey'>;

@Injectable()
export class UsersService {
  private readonly logger = new Logger(UsersService.name);

  constructor(
    @InjectRepository(User) private readonly usersRepository: Repository<User>,
  ) {}

  async createUser(data: CreateUserData): Promise<User> {
    const user = this.usersRepository.create(data);

    try {
      return await this.usersRepository.save(user);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new ConflictException('Email is already registered');
      }
      throw error;
    }
  }

  findByEmail(email: string): Promise<User | null> {
    return this.usersRepository.findOne({ where: { email } });
  }

  /**
   * Locks the user row until the transaction ends, so the status cannot change
   * between the check and the update. Must be called inside a transaction.
   *
   * `FOR NO KEY UPDATE`, not `FOR UPDATE`: it still blocks other writers of
   * this row, but not the foreign key checks of inserts that reference it
   * (e.g. `user_roles`). With `FOR UPDATE`, a confirmation (user row, then
   * the RBAC state row) and an admin role change for the same user (state
   * row, then the user's FK check) could deadlock. Enough here, because the
   * id is never changed.
   */
  findByIdForUpdate(id: string): Promise<User | null> {
    return this.usersRepository.findOne({
      where: { id },
      lock: { mode: 'for_no_key_update' },
    });
  }

  /**
   * Only `id` and `status`, without a lock: refresh (and later the access
   * check) needs nothing else to decide, and never loads the password hash.
   */
  findStatusById(id: string): Promise<Pick<User, 'id' | 'status'> | null> {
    return this.usersRepository.findOne({
      where: { id },
      select: { id: true, status: true },
    });
  }

  async updateStatus(id: string, status: UserStatus): Promise<void> {
    await this.usersRepository.update(id, { status });
  }

  /**
   * Only the columns of the safe profile, so `password_hash` is never loaded.
   * `null` when there is no such user.
   */
  findProfileById(id: string): Promise<UserProfileSource | null> {
    return this.readById(id, 'profile', {
      id: true,
      email: true,
      displayName: true,
      photoKey: true,
      status: true,
      createdAt: true,
      updatedAt: true,
    });
  }

  /** Only what the photo route needs to decide whether to touch storage. */
  findPhotoRefById(id: string): Promise<UserPhotoRef | null> {
    return this.readById(id, 'photo', {
      id: true,
      status: true,
      photoKey: true,
    });
  }

  /**
   * A read by id for the 1.4 routes, after the rights checks:
   * - an id that is not a UUID cannot exist (`users.id` is `uuid`), so it is
   *   `null` (404) without a query; sent to Postgres, the failed cast would
   *   be an error and look like an outage;
   * - any query error is the database's fault, not the client's: 503.
   */
  private async readById<K extends keyof User>(
    id: string,
    operation: 'profile' | 'photo',
    select: Record<K, true>,
  ): Promise<Pick<User, K> | null> {
    if (!isUUID(id)) {
      return null;
    }

    try {
      return await this.usersRepository.findOne({ where: { id }, select });
    } catch (error) {
      // Error name only: the message may contain the query and its values.
      this.logger.error(
        `User ${operation} read failed, reason=database: ${(error as Error).name}`,
      );
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'User data is temporarily unavailable',
        ),
      );
    }
  }
}
