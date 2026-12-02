import {
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { isUUID } from 'class-validator';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { STORAGE_ADAPTER } from '@/core/storage/storage.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { UserProfileSource } from './dto/user-profile.dto';
import { PhotoPipelineService } from './photo-pipeline.service';
import type { PhotoUpload } from './photo-upload';
import { UsersService } from './users.service';

/**
 * Photo changes (1.5 §1.3.4). The order is what keeps the profile
 * consistent when storage or the database fails halfway:
 *
 * 1. Normalize the image (400 / 415). Nothing is stored yet.
 * 2. Write the new object under a new random key. If storage fails: 503,
 *    and the database is not touched, so the profile keeps its old photo.
 * 3. One transaction switches `photo_key` and queues the old object for
 *    deletion (`UsersService.replacePhoto`).
 * 4. If that transaction fails (404, 409, a DB outage), nothing points to
 *    the new object: try to delete it, then report the original error.
 *
 * The old object is never deleted here. The cleanup worker does it after
 * the commit, so a slow or broken storage can't fail the response or roll
 * back the profile.
 */
@Injectable()
export class UserPhotoService {
  private readonly logger = new Logger(UserPhotoService.name);

  constructor(
    private readonly pipeline: PhotoPipelineService,
    @Inject(STORAGE_ADAPTER) private readonly storage: StorageAdapter,
    private readonly usersService: UsersService,
  ) {}

  async replace(
    userId: string,
    upload: PhotoUpload,
  ): Promise<UserProfileSource> {
    // Not a UUID: the user can't exist. Answer before any image work or
    // storage write, so no object is left behind for a made-up id.
    if (!isUUID(userId)) {
      throw new NotFoundException('User not found');
    }

    const photo = await this.pipeline.normalize(upload.data, upload.mimetype);

    const written = await this.storage.write(photo.key, photo.data);
    if (written.status !== 'written') {
      this.logger.warn(
        `Photo upload refused, userId=${userId}, reason=storage_unavailable`,
      );
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Photo storage is temporarily unavailable',
        ),
      );
    }

    try {
      return await this.usersService.replacePhoto(userId, photo.key);
    } catch (error) {
      await this.discardUnusedObject(photo.key, userId);
      throw error;
    }
  }

  /**
   * Deletes an object no profile points to. A failure is only logged: the
   * periodic sweep (task 16) removes objects older than one hour that no
   * `users.photo_key` uses. The key is never logged.
   */
  private async discardUnusedObject(
    key: string,
    userId: string,
  ): Promise<void> {
    const result = await this.storage.delete(key);
    if (result.status === 'unavailable') {
      this.logger.warn(
        `Unused photo object left for the orphan sweep, userId=${userId}, reason=storage_unavailable`,
      );
    }
  }
}
