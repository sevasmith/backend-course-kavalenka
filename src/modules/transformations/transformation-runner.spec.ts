import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  GatewayTimeoutException,
  ServiceUnavailableException,
} from '@nestjs/common';

import type { ConfigService } from '@/core/config/config.service';
import * as fakes from '../../../test/fixtures/fake-transformers';
import {
  TransformationRunner,
  TransformerCrashedError,
} from './transformation-runner';
import type { TransformationJob } from './transformation-thread';
import type { Transformer } from './transformer.types';

/**
 * Real worker threads with the fake transformers of
 * `test/fixtures/fake-transformers.ts`. Each thread compiles TypeScript on
 * start, so the generous limits below are about slow CI machines, not the
 * runner.
 */
jest.setTimeout(30_000);

const NORMAL_TIMEOUT_MS = 15_000;
const SHORT_TIMEOUT_MS = 4_000;

function createRunner({
  timeoutMs = NORMAL_TIMEOUT_MS,
  threads = 2,
} = {}): TransformationRunner {
  const values: Record<string, number> = {
    TRANSFORMATION_TIMEOUT_MS: timeoutMs,
    TRANSFORMATION_WORKER_POOL_SIZE: threads,
  };
  const config = { get: (key: string) => values[key] } as ConfigService;
  return new TransformationRunner(config);
}

describe('TransformationRunner', () => {
  let dir: string;
  let runners: TransformationRunner[];
  let jobCount: number;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'transformation-runner-'));
    runners = [];
    jobCount = 0;
  });

  afterEach(async () => {
    await Promise.all(runners.map((runner) => runner.onModuleDestroy()));
    await rm(dir, { recursive: true, force: true });
  });

  const runner = (options?: Parameters<typeof createRunner>[0]) => {
    const created = createRunner(options);
    runners.push(created);
    return created;
  };

  /** A job for `transformer` with its own input and output files. */
  async function job(
    transformer: Transformer<never>,
    {
      input = 'hello',
      params = {},
      maxOutputBytes = 1024,
    }: { input?: string; params?: unknown; maxOutputBytes?: number } = {},
  ): Promise<TransformationJob> {
    jobCount += 1;
    const inputPath = path.join(dir, `input-${jobCount}`);
    await writeFile(inputPath, input);
    return {
      modulePath: transformer.modulePath,
      source: transformer.source,
      target: transformer.target,
      inputPath,
      outputPath: path.join(dir, `output-${jobCount}`),
      maxOutputBytes,
      params,
    };
  }

  it('runs the transformer in a thread and returns its result', async () => {
    const work = await job(fakes.upperCase);

    const result = await runner().run(work);

    expect(result).toEqual({
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: 5,
    });
    expect(await readFile(work.outputPath, 'utf8')).toBe('HELLO');
  });

  it('passes the params to the transformer', async () => {
    const work = await job(fakes.echoParams, { params: { greeting: 'hi' } });

    await runner().run(work);

    expect(await readFile(work.outputPath, 'utf8')).toBe('hi');
  });

  it('returns an expected failure as the safe result', async () => {
    const result = await runner().run(await job(fakes.rejectsFile));

    expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
  });

  it('turns a result over the limit into payload_too_large', async () => {
    const work = await job(fakes.writesTooMuch, { maxOutputBytes: 4096 });

    const result = await runner().run(work);

    expect(result).toEqual({ outcome: 'error', code: 'payload_too_large' });
    expect((await stat(work.outputPath)).size).toBeLessThanOrEqual(4096);
  });

  it('turns a thrown error into a crash without its message', async () => {
    const error = await runner()
      .run(await job(fakes.throwsError))
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(TransformerCrashedError);
    expect(String((error as Error).message)).not.toContain('secret');
  });

  it('treats success without an ended output as a crash', async () => {
    await expect(runner().run(await job(fakes.forgetsToEnd))).rejects.toThrow(
      TransformerCrashedError,
    );
  });

  it('is a crash when the module has no transformer for the direction', async () => {
    const work = await job(fakes.upperCase);

    await expect(runner().run({ ...work, target: 'unknown' })).rejects.toThrow(
      TransformerCrashedError,
    );
  });

  it('stops a thread that a leftover timer would keep alive', async () => {
    const instance = runner();

    const result = await instance.run(await job(fakes.leavesTimer));

    expect(result).toMatchObject({ outcome: 'success' });
    expect(instance['workers'].size).toBe(0);
  });

  describe('timeout', () => {
    it('is 504 for a busy loop and stops the thread', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS });
      const startedAt = Date.now();

      await expect(instance.run(await job(fakes.busyLoop))).rejects.toThrow(
        GatewayTimeoutException,
      );

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
        SHORT_TIMEOUT_MS - 50,
      );
      // `run()` rejects only after the thread has stopped.
      expect(instance['workers'].size).toBe(0);
      expect(instance['activeThreads']).toBe(0);
    });

    it('keeps the main thread and other jobs running meanwhile', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS, threads: 2 });
      let ticks = 0;
      const ticker = setInterval(() => (ticks += 1), 50);

      try {
        const busy = instance.run(await job(fakes.busyLoop));
        const fast = await instance.run(await job(fakes.upperCase));

        expect(fast).toMatchObject({ outcome: 'success' });
        await expect(busy).rejects.toThrow(GatewayTimeoutException);
        // The event loop kept ticking while a thread spun at 100% CPU.
        expect(ticks).toBeGreaterThan(SHORT_TIMEOUT_MS / 50 / 2);
      } finally {
        clearInterval(ticker);
      }
    });
  });

  describe('thread limit', () => {
    it('runs jobs over the limit one after another', async () => {
      const instance = runner({ threads: 1 });

      const results = await Promise.all([
        instance.run(await job(fakes.upperCase, { input: 'a' })),
        instance.run(await job(fakes.upperCase, { input: 'b' })),
      ]);

      expect(results).toEqual([
        expect.objectContaining({ outcome: 'success' }),
        expect.objectContaining({ outcome: 'success' }),
      ]);
      expect(instance['activeThreads']).toBe(0);
    });

    it('counts the waiting time in the limit, and a timed-out job never starts', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS, threads: 1 });
      const waitingJob = await job(fakes.upperCase);

      const busy = instance.run(await job(fakes.busyLoop));
      const waiting = instance.run(waitingJob);

      await expect(waiting).rejects.toThrow(GatewayTimeoutException);
      await expect(busy).rejects.toThrow(GatewayTimeoutException);
      await expect(stat(waitingJob.outputPath)).rejects.toMatchObject({
        code: 'ENOENT',
      });
      expect(instance['waiting']).toHaveLength(0);
    });
  });

  describe('onModuleDestroy', () => {
    it('stops running threads and refuses waiting jobs', async () => {
      const instance = createRunner({ threads: 1 });

      const busyJob = await job(fakes.busyLoop);
      const waitingJob = await job(fakes.upperCase);
      // Both settle during shutdown: collect them before it starts.
      const outcomes = Promise.allSettled([
        instance.run(busyJob),
        instance.run(waitingJob),
      ]);
      // Let the busy thread start before shutting down.
      await new Promise((resolve) => setTimeout(resolve, 200));
      await instance.onModuleDestroy();

      const [busy, waiting] = await outcomes;
      expect(busy).toMatchObject({ status: 'rejected' });
      expect((busy as PromiseRejectedResult).reason).toBeInstanceOf(
        TransformerCrashedError,
      );
      expect((waiting as PromiseRejectedResult).reason).toBeInstanceOf(
        ServiceUnavailableException,
      );
      expect(instance['workers'].size).toBe(0);
    });
  });
});
