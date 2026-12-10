import type { Repository } from 'typeorm';

import { UserDataEraserRegistry } from '@/core/erasure/user-data-eraser.registry';
import {
  ErasureFailureCode,
  TRANSFORMATIONS_ERASER,
} from '@/core/erasure/user-data-eraser.types';
import type { UserDataEraser } from '@/core/erasure/user-data-eraser.types';
import type { Transformation } from './transformation.entity';
import { TransformationsEraser } from './transformations.eraser';

describe('TransformationsEraser', () => {
  const userId = '6d1f0c2a-3b4e-4f5a-8b9c-0d1e2f3a4b5c';
  const jobId = '0123456789abcdef0123456789abcdef';

  let remove: jest.Mock;
  let registry: UserDataEraserRegistry;
  let eraser: TransformationsEraser;

  /** Called through the contract, the way the deletion worker calls it. */
  const erase = () => (eraser as UserDataEraser).eraseUserData(userId, jobId);

  beforeEach(() => {
    remove = jest.fn().mockResolvedValue({ affected: 3, raw: [] });
    registry = new UserDataEraserRegistry();
    eraser = new TransformationsEraser(
      { delete: remove } as unknown as Repository<Transformation>,
      registry,
    );
  });

  it('registers itself under its name on module init', () => {
    eraser.onModuleInit();

    expect(eraser.name).toBe(TRANSFORMATIONS_ERASER);
    expect(registry.list()).toEqual([eraser]);
    expect(registry.missingRequired()).not.toContain(TRANSFORMATIONS_ERASER);
  });

  it('deletes only the history rows of this user and succeeds', async () => {
    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(remove).toHaveBeenCalledWith({ userId });
  });

  it('succeeds when there are no rows (no history or a repeated run)', async () => {
    remove.mockResolvedValue({ affected: 0, raw: [] });

    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
  });

  it('is idempotent: a second call succeeds again', async () => {
    await erase();
    remove.mockResolvedValue({ affected: 0, raw: [] });

    await expect(erase()).resolves.toEqual({ outcome: 'succeeded' });
  });

  it('turns a database error into a retryable failure without its message', async () => {
    remove.mockRejectedValue(
      new Error(`delete from transformations where user_id = '${userId}'`),
    );

    const result = await erase();

    expect(result).toEqual({
      outcome: 'retryable_failure',
      code: ErasureFailureCode.DATABASE_UNAVAILABLE,
    });
    expect(JSON.stringify(result)).not.toContain(userId);
  });
});
