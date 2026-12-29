import { Readable } from 'node:stream';

import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import { apiError, ErrorCode } from '@/core/http/api-error';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { UserProfileSource } from './dto/user-profile.dto';
import { PhotoPipelineService } from './photo-pipeline.service';
import { UserPhotoService } from './user-photo.service';
import { UserStatus } from './user.types';
import { UsersReadUnavailableError } from './users-read-audit';
import { UserNotEditableError, UsersService } from './users.service';

describe('UserPhotoService', () => {
  const USER_ID = '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f';
  const NEW_KEY = 'avatars/0123456789abcdef0123456789abcdef.webp';
  const upload = { data: Buffer.from('raw'), mimetype: 'image/png' };
  const webp = Buffer.from('webp');

  const profile: UserProfileSource = {
    id: USER_ID,
    email: 'ann@example.test',
    displayName: 'Ann',
    photoKey: NEW_KEY,
    status: UserStatus.ACTIVE,
    createdAt: new Date('2026-01-01T00:00:00Z'),
    updatedAt: new Date('2026-01-02T00:00:00Z'),
  };

  let normalize: jest.Mock;
  let read: jest.Mock;
  let write: jest.Mock;
  let remove: jest.Mock;
  let replacePhoto: jest.Mock;
  let service: UserPhotoService;

  beforeEach(() => {
    normalize = jest.fn().mockResolvedValue({ key: NEW_KEY, data: webp });
    read = jest.fn();
    write = jest.fn().mockResolvedValue({ status: 'written' });
    remove = jest.fn().mockResolvedValue({ status: 'found' });
    replacePhoto = jest.fn().mockResolvedValue(profile);
    service = new UserPhotoService(
      { normalize } as unknown as PhotoPipelineService,
      { read, write, delete: remove } as unknown as StorageAdapter,
      { replacePhoto } as unknown as UsersService,
    );
  });

  it('normalizes, writes the object, then switches the profile', async () => {
    await expect(service.replace(USER_ID, upload)).resolves.toBe(profile);

    expect(normalize).toHaveBeenCalledWith(upload.data, 'image/png');
    expect(write).toHaveBeenCalledWith(NEW_KEY, webp);
    expect(replacePhoto).toHaveBeenCalledWith(USER_ID, NEW_KEY);
    expect(write.mock.invocationCallOrder[0]).toBeLessThan(
      replacePhoto.mock.invocationCallOrder[0],
    );
    expect(remove).not.toHaveBeenCalled();
  });

  it('is 404 for a non-UUID id before any image or storage work', async () => {
    await expect(service.replace('not-a-uuid', upload)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(normalize).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
  });

  it('stores nothing when the image is refused', async () => {
    normalize.mockRejectedValue(new BadRequestException('bad image'));

    await expect(service.replace(USER_ID, upload)).rejects.toBeInstanceOf(
      BadRequestException,
    );
    expect(write).not.toHaveBeenCalled();
    expect(replacePhoto).not.toHaveBeenCalled();
  });

  it('is 503 and leaves the profile alone when storage is down', async () => {
    write.mockResolvedValue({ status: 'unavailable' });

    const error: unknown = await service
      .replace(USER_ID, upload)
      .catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getResponse()).toMatchObject({
      code: 'service_unavailable',
    });
    expect(replacePhoto).not.toHaveBeenCalled();
  });

  it('deletes the new object when the transaction fails, then rethrows', async () => {
    const conflict = new UserNotEditableError();
    replacePhoto.mockRejectedValue(conflict);

    await expect(service.replace(USER_ID, upload)).rejects.toBe(conflict);
    expect(remove).toHaveBeenCalledWith(NEW_KEY);
  });

  it('keeps the original error when that delete fails too', async () => {
    const outage = new Error('connection terminated');
    replacePhoto.mockRejectedValue(outage);
    remove.mockResolvedValue({ status: 'unavailable' });

    await expect(service.replace(USER_ID, upload)).rejects.toBe(outage);
  });

  describe('open', () => {
    const KEY = 'avatars/bob.webp';

    /** Opens the photo, expects a 503 and returns its audit reason. */
    const failureReason = async () => {
      const error: unknown = await service.open(KEY).catch((e: unknown) => e);

      expect(error).toBeInstanceOf(UsersReadUnavailableError);
      expect((error as UsersReadUnavailableError).getStatus()).toBe(503);
      // The same body for every reason; the audit line tells them apart.
      expect((error as UsersReadUnavailableError).getResponse()).toEqual(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'User photo is temporarily unavailable',
        ),
      );
      return (error as UsersReadUnavailableError).reason;
    };

    it('returns the stream of the object with all its bytes', async () => {
      const stream = Readable.from([Buffer.from('webp-'), Buffer.from('end')]);
      read.mockResolvedValue({ status: 'found', stream });

      const opened = await service.open(KEY);

      expect(read).toHaveBeenCalledWith(KEY);
      expect(opened).toBe(stream);
      expect(Buffer.concat(await opened.toArray()).toString()).toBe('webp-end');
    });

    it.each([
      ['unavailable', 'storage'],
      ['not_found', 'photo_object_missing'],
    ])('is 503 when storage returns %s', async (status, reason) => {
      read.mockResolvedValue({ status });

      expect(await failureReason()).toBe(reason);
    });

    it('is 503 when the stream fails before the first byte, and closes it', async () => {
      const stream = new Readable({
        read() {
          this.destroy(new Error('connection reset'));
        },
      });
      read.mockResolvedValue({ status: 'found', stream });

      expect(await failureReason()).toBe('storage');
      expect(stream.destroyed).toBe(true);
    });
  });
});
