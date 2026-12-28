import { Logger } from '@nestjs/common';
import type { Repository } from 'typeorm';

import {
  RATE_LIMIT_CLEANUP_BATCH_SIZE,
  RATE_LIMIT_CLEANUP_MAX_BATCHES,
  RateLimitCleanupWorker,
} from './rate-limit-cleanup.worker';
import type { RateLimitCounter } from './rate-limit-counter.entity';

/** Which rows are deleted is tested in `test/rate-limits.e2e-spec.ts`. */
describe('RateLimitCleanupWorker', () => {
  let query: jest.Mock;
  let error: jest.SpyInstance;
  let worker: RateLimitCleanupWorker;

  beforeEach(() => {
    query = jest.fn();
    error = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    worker = new RateLimitCleanupWorker({
      query,
    } as unknown as Repository<RateLimitCounter>);
  });

  afterEach(() => error.mockRestore());

  it('repeats full batches until a short one', async () => {
    query
      .mockResolvedValueOnce([[], RATE_LIMIT_CLEANUP_BATCH_SIZE])
      .mockResolvedValueOnce([[], 3]);

    expect(await worker.runOnce()).toBe(RATE_LIMIT_CLEANUP_BATCH_SIZE + 3);
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('stops after the maximum number of batches', async () => {
    query.mockResolvedValue([[], RATE_LIMIT_CLEANUP_BATCH_SIZE]);

    await worker.runOnce();

    expect(query).toHaveBeenCalledTimes(RATE_LIMIT_CLEANUP_MAX_BATCHES);
  });

  it('logs a failed run by the error class and tries again later', async () => {
    query.mockRejectedValueOnce(new TypeError('DELETE FROM secret'));
    query.mockResolvedValueOnce([[], 0]);

    await expect(worker.tick()).resolves.toBeUndefined();
    await worker.tick();

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      'Rate limit cleanup failed, error=TypeError',
    );
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('skips a tick while the previous run is still going', async () => {
    let finish: (value: unknown) => void = () => undefined;
    query.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

    const running = worker.tick();
    await worker.tick();
    expect(query).toHaveBeenCalledTimes(1);

    finish([[], 0]);
    await running;
  });
});
