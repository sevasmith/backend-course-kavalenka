import type { Repository } from 'typeorm';

import type { StorageCleanupJob } from '@/core/storage/storage-cleanup-job.entity';
import { StorageCleanupJobReason } from '@/core/storage/storage-cleanup-job.types';
import type { StorageAdapter } from '@/core/storage/storage.types';
import {
  ORPHAN_MIN_AGE_MS,
  ORPHAN_SWEEP_CHUNK_SIZE,
  PhotoOrphanSweepService,
} from './photo-orphan-sweep.service';
import { PHOTO_KEY_PREFIX } from './photo-pipeline.types';

/**
 * The SQL (`NOT EXISTS` on `users.photo_key`, `ON CONFLICT`) runs against
 * a real database in the e2e tests. Here: which keys reach it, and that
 * errors and outages never escape.
 */
describe('PhotoOrphanSweepService', () => {
  const now = new Date('2026-12-03T12:00:00Z');
  const ago = (ms: number) => new Date(now.getTime() - ms);
  const OLD_KEY = 'avatars/00000000000000000000000000000001.webp';
  const YOUNG_KEY = 'avatars/00000000000000000000000000000002.webp';

  let list: jest.Mock;
  let query: jest.Mock;
  let service: PhotoOrphanSweepService;

  beforeEach(() => {
    list = jest.fn();
    query = jest.fn().mockResolvedValue([]);
    service = new PhotoOrphanSweepService(
      { list } as unknown as StorageAdapter,
      { query } as unknown as Repository<StorageCleanupJob>,
    );
  });

  it('checks only objects older than one hour, under the avatars prefix', async () => {
    list.mockResolvedValue({
      status: 'listed',
      objects: [
        { key: OLD_KEY, lastModified: ago(ORPHAN_MIN_AGE_MS + 1) },
        { key: YOUNG_KEY, lastModified: ago(ORPHAN_MIN_AGE_MS - 1) },
      ],
    });
    query.mockResolvedValue([{ id: 'job-1' }]);

    await expect(service.sweep(now)).resolves.toEqual({
      checked: 1,
      queued: 1,
    });

    expect(list).toHaveBeenCalledWith(PHOTO_KEY_PREFIX);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('NOT EXISTS');
    expect(sql).toContain('ON CONFLICT (object_key) DO NOTHING');
    expect(params).toEqual([[OLD_KEY], StorageCleanupJobReason.ORPHAN_UPLOAD]);
  });

  it('logs one creation line per new job: its id and reason, never the key', async () => {
    const log = jest.fn();
    (service as unknown as { logger: { log: jest.Mock } }).logger.log = log;
    list.mockResolvedValue({
      status: 'listed',
      objects: [
        { key: OLD_KEY, lastModified: ago(ORPHAN_MIN_AGE_MS + 1) },
        { key: YOUNG_KEY, lastModified: ago(ORPHAN_MIN_AGE_MS + 1) },
      ],
    });
    // One key was already queued: `ON CONFLICT` returns a row only for the other.
    query.mockResolvedValue([{ id: 'job-1' }]);

    await service.sweep(now);

    expect(log).toHaveBeenCalledWith(
      'Storage cleanup job created, jobId=job-1, reason=orphan_upload',
    );
    const creations = log.mock.calls.filter(([line]: [string]) =>
      line.startsWith('Storage cleanup job created'),
    );
    expect(creations).toHaveLength(1);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(OLD_KEY);
    expect(logged).not.toContain(YOUNG_KEY);
  });

  it('runs no SQL when nothing is old enough', async () => {
    list.mockResolvedValue({
      status: 'listed',
      objects: [{ key: YOUNG_KEY, lastModified: now }],
    });

    await expect(service.sweep(now)).resolves.toEqual({
      checked: 0,
      queued: 0,
    });
    expect(query).not.toHaveBeenCalled();
  });

  it('splits many keys into chunks and adds up the queued jobs', async () => {
    const objects = Array.from(
      { length: ORPHAN_SWEEP_CHUNK_SIZE + 2 },
      (_, i) => ({
        key: `avatars/${i}.webp`,
        lastModified: ago(2 * ORPHAN_MIN_AGE_MS),
      }),
    );
    list.mockResolvedValue({ status: 'listed', objects });
    query
      .mockResolvedValueOnce([{ id: 'a' }, { id: 'b' }])
      .mockResolvedValueOnce([{ id: 'c' }]);

    await expect(service.sweep(now)).resolves.toEqual({
      checked: ORPHAN_SWEEP_CHUNK_SIZE + 2,
      queued: 3,
    });
    const chunks = query.mock.calls.map(
      ([, params]) => (params as [string[]])[0].length,
    );
    expect(chunks).toEqual([ORPHAN_SWEEP_CHUNK_SIZE, 2]);
  });

  it('does nothing when storage cannot list, never treating it as empty', async () => {
    list.mockResolvedValue({ status: 'unavailable' });

    await expect(service.sweep(now)).resolves.toBeNull();
    expect(query).not.toHaveBeenCalled();
  });

  describe('tick', () => {
    it('swallows and logs a database error without the message', async () => {
      const error = jest.fn();
      (service as unknown as { logger: { error: jest.Mock } }).logger.error =
        error;
      list.mockResolvedValue({
        status: 'listed',
        // `tick()` uses the real clock, so a date far in the past.
        objects: [{ key: OLD_KEY, lastModified: new Date(0) }],
      });
      query.mockRejectedValue(new Error(`bad key ${OLD_KEY}`));

      await expect(service.tick()).resolves.toBeUndefined();

      expect(error).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalledWith(expect.stringContaining(OLD_KEY));
    });

    it('skips a tick while the previous run is still going', async () => {
      let finish!: (value: unknown) => void;
      list.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));

      const first = service.tick();
      await service.tick();
      expect(list).toHaveBeenCalledTimes(1);

      finish({ status: 'listed', objects: [] });
      await first;
      list.mockResolvedValue({ status: 'listed', objects: [] });
      await service.tick();
      expect(list).toHaveBeenCalledTimes(2);
    });
  });
});
