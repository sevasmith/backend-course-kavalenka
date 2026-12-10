import type { Repository } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  PROFILE_PHOTO_ERASER,
} from '@/core/erasure/user-data-eraser.types';
import type { UserDataEraser } from '@/core/erasure/user-data-eraser.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import { ProfilePhotoEraser } from './profile-photo.eraser';
import type { User } from './user.entity';

describe('ProfilePhotoEraser', () => {
  const userId = '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c';
  const jobId = '0123456789abcdef0123456789abcdef';
  const photoKey = 'avatars/0123456789abcdef0123456789abcdef.webp';

  let findOne: jest.Mock;
  let remove: jest.Mock;
  let registry: UserDataEraserRegistry;
  let eraser: ProfilePhotoEraser;

  /** Called through the contract, the way the deletion worker calls it. */
  const erase = () => (eraser as UserDataEraser).eraseUserData(userId, jobId);

  beforeEach(() => {
    findOne = jest.fn().mockResolvedValue({ id: userId, photoKey });
    remove = jest.fn().mockResolvedValue({ status: 'found' });
    registry = new UserDataEraserRegistry();
    eraser = new ProfilePhotoEraser(
      { findOne } as unknown as Repository<User>,
      { delete: remove } as unknown as StorageAdapter,
      registry,
    );
  });

  it('registers itself under its name on module init', () => {
    eraser.onModuleInit();

    expect(eraser.name).toBe(PROFILE_PHOTO_ERASER);
    expect(registry.list()).toEqual([eraser]);
    expect(registry.missingRequired()).not.toContain(PROFILE_PHOTO_ERASER);
  });

  it('reads only the photo key of the user', async () => {
    await erase();

    expect(findOne).toHaveBeenCalledWith({
      where: { id: userId },
      select: { id: true, photoKey: true },
    });
  });

  it.each([
    ['the user has no photo', { id: userId, photoKey: null }],
    ['there is no user row', null],
  ])('succeeds without calling storage when %s', async (_case, row) => {
    findOne.mockResolvedValue(row);

    await expect(erase()).resolves.toEqual({
      outcome: 'succeeded',
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('deletes the photo object and succeeds', async () => {
    await expect(erase()).resolves.toEqual({
      outcome: 'succeeded',
    });
    expect(remove).toHaveBeenCalledWith(photoKey);
  });

  it('succeeds when the object is already gone (a repeated run)', async () => {
    remove.mockResolvedValue({ status: 'not_found' });

    await expect(erase()).resolves.toEqual({
      outcome: 'succeeded',
    });
  });

  it('returns a retryable failure when storage is unavailable', async () => {
    remove.mockResolvedValue({ status: 'unavailable' });

    await expect(erase()).resolves.toEqual({
      outcome: 'retryable_failure',
      code: ErasureFailureCode.STORAGE_UNAVAILABLE,
    });
  });

  it('turns an adapter exception into a retryable failure without its message', async () => {
    remove.mockRejectedValue(new Error(`cannot delete ${photoKey}`));

    const result = await erase();

    expect(result).toEqual({
      outcome: 'retryable_failure',
      code: ErasureFailureCode.STORAGE_UNAVAILABLE,
    });
    expect(JSON.stringify(result)).not.toContain(photoKey);
  });

  it('returns a retryable failure when the user row cannot be read', async () => {
    findOne.mockRejectedValue(new Error('connection refused'));

    await expect(erase()).resolves.toEqual({
      outcome: 'retryable_failure',
      code: ErasureFailureCode.DATABASE_UNAVAILABLE,
    });
    expect(remove).not.toHaveBeenCalled();
  });

  it('does not clear photo_key: the final anonymization does that', async () => {
    const update = jest.fn();
    eraser = new ProfilePhotoEraser(
      { findOne, update } as unknown as Repository<User>,
      { delete: remove } as unknown as StorageAdapter,
      registry,
    );

    await erase();

    expect(update).not.toHaveBeenCalled();
  });
});
