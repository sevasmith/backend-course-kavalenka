import type { Repository } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  TRANSFORMATIONS_ERASER,
} from '@/core/erasure/user-data-eraser.types';
import type { UserDataEraser } from '@/core/erasure/user-data-eraser.types';
import type {
  RemovableTransformation,
  TransformationRemover,
} from './transformation-remover';
import type { Transformation } from './transformation.entity';
import {
  ERASER_BATCH_SIZE,
  TransformationsEraser,
} from './transformations.eraser';

describe('TransformationsEraser', () => {
  const userId = '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c';
  const jobId = '0123456789abcdef0123456789abcdef';

  /** The user's rows: `SELECT` reads the start, `deleteRows` removes. */
  let table: RemovableTransformation[];
  let query: jest.Mock;
  let deleteSavedObjects: jest.Mock;
  let deleteRows: jest.Mock;
  let registry: UserDataEraserRegistry;
  let eraser: TransformationsEraser;

  const seed = (count: number): void => {
    table = Array.from({ length: count }, (_, i) => ({
      id: `id-${i}`,
      userId,
      key: `key-${i}`,
      size: 5,
      storageStatus: 'available',
    }));
  };

  /** Called through the contract, the way the deletion worker calls it. */
  const erase = () => (eraser as UserDataEraser).eraseUserData(userId, jobId);

  beforeEach(() => {
    seed(3);
    query = jest.fn((_sql: string, [, limit]: [string, number]) =>
      Promise.resolve(table.slice(0, limit)),
    );
    deleteSavedObjects = jest.fn().mockResolvedValue(true);
    deleteRows = jest.fn((rows: RemovableTransformation[]) => {
      table = table.filter((row) => !rows.includes(row));
      return Promise.resolve(rows.length);
    });
    registry = new UserDataEraserRegistry();
    eraser = new TransformationsEraser(
      { query } as unknown as Repository<Transformation>,
      { deleteSavedObjects, deleteRows } as unknown as TransformationRemover,
      registry,
    );
  });

  it('registers itself under its name on module init', () => {
    eraser.onModuleInit();

    expect(eraser.name).toBe(TRANSFORMATIONS_ERASER);
    expect(registry.list()).toEqual([eraser]);
    expect(registry.missingRequired()).not.toContain(TRANSFORMATIONS_ERASER);
  });

  it('deletes the saved objects of this user, then the rows', async () => {
    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });

    expect(query).toHaveBeenCalledWith(
      expect.stringContaining('WHERE user_id = $1'),
      [userId, ERASER_BATCH_SIZE],
    );
    expect(table).toEqual([]);
    // The cause that keeps the user id out of the audit lines.
    expect(deleteSavedObjects).toHaveBeenCalledWith(
      expect.anything(),
      'user_deletion',
    );
    expect(deleteSavedObjects.mock.invocationCallOrder[0]).toBeLessThan(
      deleteRows.mock.invocationCallOrder[0],
    );
  });

  it('succeeds when there are no rows, and again on a repeated run', async () => {
    await erase();
    deleteRows.mockClear();

    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
    expect(deleteRows).not.toHaveBeenCalled();
  });

  it('works through a long history in batches', async () => {
    seed(ERASER_BATCH_SIZE + 1);

    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
    expect(deleteRows).toHaveBeenCalledTimes(2);
    expect(table).toEqual([]);
  });

  it('handles a row that changed under it again', async () => {
    deleteRows.mockResolvedValueOnce(0);

    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
    expect(deleteSavedObjects).toHaveBeenCalledTimes(2);
    expect(table).toEqual([]);
  });

  it('keeps the rows and asks for a retry when storage is unavailable', async () => {
    deleteSavedObjects.mockResolvedValue(false);

    await expect(erase()).resolves.toEqual({
      outcome: 'retryable_failure',
      code: ErasureFailureCode.STORAGE_UNAVAILABLE,
    });
    expect(deleteRows).not.toHaveBeenCalled();
  });

  it.each([
    ['SELECT', () => query],
    ['DELETE', () => deleteRows],
  ])(
    'turns a database error in the %s into a retryable failure without its message',
    async (_name, mock) => {
      mock().mockRejectedValue(new Error(`user_id = '${userId}'`));

      const result = await erase();

      expect(result).toEqual({
        outcome: 'retryable_failure',
        code: ErasureFailureCode.DATABASE_UNAVAILABLE,
      });
      expect(JSON.stringify(result)).not.toContain(userId);
    },
  );
});
