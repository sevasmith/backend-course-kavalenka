import type { Repository } from 'typeorm';

import type { StorageAdapter } from '@/core/storage/storage.types';
import { generateSavedResultKey } from './saved-result-key';
import type { TransformationPendingArea } from './transformation-pending-area';
import { TransformationRemover } from './transformation-remover';
import type { RemovableTransformation } from './transformation-remover';
import type {
  DeleteAuditEvent,
  TransformationStorageAuditLogger,
} from './transformation-storage-audit.logger';
import type { Transformation } from './transformation.entity';

/** The `DELETE` itself runs against a real database in the e2e tests. */
describe('TransformationRemover', () => {
  let calls: string[];
  let query: jest.Mock;
  let deleteCopy: jest.Mock;
  let deleteObject: jest.Mock;
  let remover: TransformationRemover;
  let events: DeleteAuditEvent[];

  const deleteAll = (rows: RemovableTransformation[]) =>
    remover.deleteSavedObjects(rows, 'history_retention');

  const row = (
    storageStatus: RemovableTransformation['storageStatus'],
    key: string | null = generateSavedResultKey(),
  ): RemovableTransformation => ({
    id: `id-${storageStatus}`,
    userId: 'user-1',
    key,
    size: 5,
    storageStatus,
  });

  beforeEach(() => {
    calls = [];
    events = [];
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
      {
        record: (event: DeleteAuditEvent) => events.push(event),
      } as unknown as TransformationStorageAuditLogger,
    );
  });

  describe('deleteSavedObjects', () => {
    it('deletes the waiting copy, then the object, of every row with a key', async () => {
      const pending = row('pending');
      const available = row('available');

      await expect(
        deleteAll([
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

      await expect(deleteAll([row('pending')])).resolves.toBe(true);
    });

    it('stops at the first object storage could not delete', async () => {
      deleteObject.mockResolvedValue({ status: 'unavailable' });

      await expect(
        deleteAll([row('available'), row('available')]),
      ).resolves.toBe(false);
      expect(deleteObject).toHaveBeenCalledTimes(1);
    });

    it('fails when the waiting copy could not be deleted', async () => {
      deleteCopy.mockResolvedValue({ status: 'unavailable' });

      await expect(deleteAll([row('pending')])).resolves.toBe(false);
    });

    it('treats a throwing adapter as unavailable', async () => {
      deleteObject.mockRejectedValue(new Error('secret-key'));

      await expect(deleteAll([row('available')])).resolves.toBe(false);
    });

    it('never asks the waiting area about a key it would refuse', async () => {
      await expect(deleteAll([row('available', 'other/key')])).resolves.toBe(
        true,
      );
      expect(calls).toEqual(['object other/key']);
    });
  });

  describe('audit', () => {
    it('logs one event per saved file, without its key', async () => {
      await deleteAll([row('available'), row('not_requested', null)]);

      expect(events).toEqual([
        {
          action: 'delete',
          cause: 'history_retention',
          userId: 'user-1',
          transformationId: 'id-available',
          size: 5,
          result: 'success',
          durationMs: expect.any(Number) as number,
        },
      ]);
    });

    it.each([
      ['found', 'not_found', { result: 'success' }],
      ['not_found', 'found', { result: 'success' }],
      [
        'not_found',
        'not_found',
        { result: 'success', reason: 'already_missing' },
      ],
      [
        'found',
        'unavailable',
        { result: 'retry', reason: 'storage_unavailable' },
      ],
    ])('copy %s, object %s → %j', async (copy, object, expected) => {
      deleteCopy.mockResolvedValue({ status: copy });
      deleteObject.mockResolvedValue({ status: object });

      await deleteAll([row('pending')]);

      const [{ result, reason }] = events;
      expect({ result, reason }).toEqual({ reason: undefined, ...expected });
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
