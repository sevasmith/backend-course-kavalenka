import type { Repository } from 'typeorm';

import type { StorageAdapter } from '@/core/storage/storage.types';
import { generateSavedResultKey } from './saved-result-key';
import type { TransformationPendingArea } from './transformation-pending-area';
import { TransformationRemover } from './transformation-remover';
import type { RemovableTransformation } from './transformation-remover';
import type { Transformation } from './transformation.entity';

/** The `DELETE` itself runs against a real database in the e2e tests. */
describe('TransformationRemover', () => {
  let calls: string[];
  let query: jest.Mock;
  let deleteCopy: jest.Mock;
  let deleteObject: jest.Mock;
  let remover: TransformationRemover;

  const row = (
    storageStatus: RemovableTransformation['storageStatus'],
    key: string | null = generateSavedResultKey(),
  ): RemovableTransformation => ({
    id: `id-${storageStatus}`,
    key,
    storageStatus,
  });

  beforeEach(() => {
    calls = [];
    query = jest.fn().mockResolvedValue([[], 2]);
    deleteCopy = jest.fn((key: string) => {
      calls.push(`copy ${key}`);
      return Promise.resolve({ status: 'found' });
    });
    deleteObject = jest.fn((key: string) => {
      calls.push(`object ${key}`);
      return Promise.resolve({ status: 'found' });
    });
    remover = new TransformationRemover(
      { query } as unknown as Repository<Transformation>,
      { delete: deleteObject } as unknown as StorageAdapter,
      { delete: deleteCopy } as unknown as TransformationPendingArea,
    );
  });

  describe('deleteSavedObjects', () => {
    it('deletes the waiting copy, then the object, of every row with a key', async () => {
      const pending = row('pending');
      const available = row('available');

      await expect(
        remover.deleteSavedObjects([
          pending,
          row('not_requested', null),
          row('error', null),
          available,
        ]),
      ).resolves.toBe(true);
      expect(calls).toEqual([
        `copy ${pending.key}`,
        `object ${pending.key}`,
        `copy ${available.key}`,
        `object ${available.key}`,
      ]);
    });

    it('counts a missing copy and a missing object as deleted', async () => {
      deleteCopy.mockResolvedValue({ status: 'not_found' });
      deleteObject.mockResolvedValue({ status: 'not_found' });

      await expect(remover.deleteSavedObjects([row('pending')])).resolves.toBe(
        true,
      );
    });

    it('stops at the first object storage could not delete', async () => {
      deleteObject.mockResolvedValue({ status: 'unavailable' });

      await expect(
        remover.deleteSavedObjects([row('available'), row('available')]),
      ).resolves.toBe(false);
      expect(deleteObject).toHaveBeenCalledTimes(1);
    });

    it('fails when the waiting copy could not be deleted', async () => {
      deleteCopy.mockResolvedValue({ status: 'unavailable' });

      await expect(remover.deleteSavedObjects([row('pending')])).resolves.toBe(
        false,
      );
    });

    it('treats a throwing adapter as unavailable', async () => {
      deleteObject.mockRejectedValue(new Error('secret-key'));

      await expect(
        remover.deleteSavedObjects([row('available')]),
      ).resolves.toBe(false);
    });

    it('never asks the waiting area about a key it would refuse', async () => {
      await expect(
        remover.deleteSavedObjects([row('available', 'other/key')]),
      ).resolves.toBe(true);
      expect(calls).toEqual(['object other/key']);
    });
  });

  it('deleteRows sends the selected statuses along and returns the count', async () => {
    await expect(
      remover.deleteRows([row('pending'), row('not_requested', null)]),
    ).resolves.toBe(2);
    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('t.storage_status = seen.storage_status'),
      [
        ['id-pending', 'id-not_requested'],
        ['pending', 'not_requested'],
      ],
    );
  });
});
