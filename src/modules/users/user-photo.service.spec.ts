import {
  BadRequestException,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { StorageAdapter } from '@/core/storage/storage.types';
import { UserProfileSource } from './dto/user-profile.dto';
import { PhotoPipelineService } from './photo-pipeline.service';
import { UserPhotoService } from './user-photo.service';
import { UserStatus } from './user.types';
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
  let write: jest.Mock;
  let remove: jest.Mock;
  let replacePhoto: jest.Mock;
  let service: UserPhotoService;

  beforeEach(() => {
    normalize = jest.fn().mockResolvedValue({ key: NEW_KEY, data: webp });
    write = jest.fn().mockResolvedValue({ status: 'written' });
    remove = jest.fn().mockResolvedValue({ status: 'found' });
    replacePhoto = jest.fn().mockResolvedValue(profile);
    service = new UserPhotoService(
      { normalize } as unknown as PhotoPipelineService,
      { write, delete: remove } as unknown as StorageAdapter,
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
});
