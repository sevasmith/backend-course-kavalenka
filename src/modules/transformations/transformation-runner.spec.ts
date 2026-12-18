import childProcess from 'node:child_process';
import { EventEmitter } from 'node:events';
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
import { svgToPng } from './image/svg-transformers';
import type { TransformationJob } from './transformation-process';
import type { Transformer } from './transformer.types';

/**
 * Real worker processes with the fake transformers of
 * `test/fixtures/fake-transformers.ts`. Each process compiles TypeScript on
 * start, so the generous limits below are about slow CI machines, not the
 * runner.
 */
jest.setTimeout(30_000);

const NORMAL_TIMEOUT_MS = 15_000;
const SHORT_TIMEOUT_MS = 4_000;

/**
 * About 5 KB and 4096 × 4096, so it passes every check, but its filters
 * take far longer than any limit here. All that time is spent in librsvg
 * (native code), where a worker thread can't be stopped.
 */
const SLOW_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="4096" height="4096">' +
  '<filter id="slow" x="0" y="0" width="1" height="1">' +
  '<feTurbulence baseFrequency="0.9" numOctaves="100"/>'.repeat(40) +
  '</filter>' +
  '<rect width="4096" height="4096" filter="url(#slow)"/></svg>';

function createRunner({
  timeoutMs = NORMAL_TIMEOUT_MS,
  processes = 2,
} = {}): TransformationRunner {
  const values: Record<string, number> = {
    TRANSFORMATION_TIMEOUT_MS: timeoutMs,
    TRANSFORMATION_WORKER_POOL_SIZE: processes,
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
    jest.restoreAllMocks();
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

  it('runs the transformer in a process and returns its result', async () => {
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

  it('is 503 service_unavailable when the library can not be loaded', async () => {
    const instance = runner();
    const work = await job(fakes.upperCase);

    const error = await instance
      .run({
        ...work,
        modulePath:
          require.resolve('../../../test/fixtures/fake-unloadable-transformer'),
      })
      .catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect((error as ServiceUnavailableException).getResponse()).toMatchObject({
      code: 'service_unavailable',
    });
    expect(JSON.stringify(error)).not.toContain('secret');
    expect(instance['usedSlots']).toBe(0);
  });

  it('is a crash when native code takes the process down', async () => {
    const instance = runner();

    await expect(instance.run(await job(fakes.killsItself))).rejects.toThrow(
      TransformerCrashedError,
    );
    expect(instance['usedSlots']).toBe(0);
  });

  it('is a crash when the process can not start, and frees the slot', async () => {
    const instance = runner({ processes: 1 });
    const work = await job(fakes.upperCase);
    // A real failed start: no such program, so no pid, only an `error` event.
    jest
      .spyOn(childProcess, 'fork')
      .mockImplementationOnce(() =>
        childProcess.spawn(path.join(dir, 'no-such-node')),
      );

    await expect(instance.run(work)).rejects.toThrow(TransformerCrashedError);

    expect(instance['usedSlots']).toBe(0);
    await expect(instance.run(work)).resolves.toMatchObject({
      outcome: 'success',
    });
  });

  it("hides the app's environment variables from the process", async () => {
    const work = await job(fakes.listsEnv);

    process.env.RUNNER_SPEC_SECRET = 'secret';
    try {
      await runner().run(work);
    } finally {
      delete process.env.RUNNER_SPEC_SECRET;
    }

    const names = JSON.parse(
      await readFile(work.outputPath, 'utf8'),
    ) as string[];
    expect(names).not.toContain('RUNNER_SPEC_SECRET');
    expect(names).not.toContain('PATH');
  });

  it('stops a process that a leftover timer would keep alive', async () => {
    const instance = runner();

    const result = await instance.run(await job(fakes.leavesTimer));

    expect(result).toMatchObject({ outcome: 'success' });
    expect(instance['processes'].size).toBe(0);
  });

  describe('timeout', () => {
    it('keeps an answer that arrived before the limit, however slow the exit', async () => {
      // A stand-in process: it answers at once, but takes longer than the
      // whole time limit to exit after the kill. The limit runs out in that
      // gap, after the answer is in.
      const answer = {
        outcome: 'success',
        contentType: 'text/plain',
        extension: 'txt',
        size: 5,
      } as const;
      const child = Object.assign(new EventEmitter(), {
        pid: 1,
        send: (_job: unknown, callback: (error: Error | null) => void) => {
          callback(null);
          setImmediate(() =>
            child.emit('message', { kind: 'done', result: answer }),
          );
          return true;
        },
        kill: () => {
          setTimeout(() => child.emit('exit', null, 'SIGKILL'), 300);
          return true;
        },
      });
      jest
        .spyOn(childProcess, 'fork')
        .mockReturnValueOnce(child as unknown as childProcess.ChildProcess);
      const instance = runner({ timeoutMs: 100 });

      await expect(instance.run(await job(fakes.upperCase))).resolves.toEqual(
        answer,
      );
      expect(instance['usedSlots']).toBe(0);
    });

    it('is 504 for a busy loop and kills the process', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS });
      const startedAt = Date.now();

      await expect(instance.run(await job(fakes.busyLoop))).rejects.toThrow(
        GatewayTimeoutException,
      );

      expect(Date.now() - startedAt).toBeGreaterThanOrEqual(
        SHORT_TIMEOUT_MS - 50,
      );
      // `run()` rejects only after the process is gone.
      expect(instance['processes'].size).toBe(0);
      expect(instance['usedSlots']).toBe(0);
    });

    it('is 504 on time for a slow SVG in native code, and frees the slot', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS, processes: 1 });
      const slow = await job(svgToPng, { input: SLOW_SVG });
      const next = await job(fakes.upperCase);
      const startedAt = Date.now();

      const run = instance.run(slow);
      const [child] = instance['processes'];
      await expect(run).rejects.toThrow(GatewayTimeoutException);

      // A worker thread took minutes to stop here (plan 2.2, Note 3).
      expect(Date.now() - startedAt).toBeLessThan(SHORT_TIMEOUT_MS + 1_000);
      expect(child.signalCode).toBe('SIGKILL');
      // Signal 0 only asks if the process exists.
      expect(() => process.kill(child.pid!, 0)).toThrow('ESRCH');

      await expect(instance.run(next)).resolves.toMatchObject({
        outcome: 'success',
      });
    });

    it('keeps the app and other jobs running meanwhile', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS, processes: 2 });
      let ticks = 0;
      const ticker = setInterval(() => (ticks += 1), 50);

      try {
        const busy = instance.run(await job(fakes.busyLoop));
        const fast = await instance.run(await job(fakes.upperCase));

        expect(fast).toMatchObject({ outcome: 'success' });
        await expect(busy).rejects.toThrow(GatewayTimeoutException);
        // The event loop kept ticking while a process spun at 100% CPU.
        expect(ticks).toBeGreaterThan(SHORT_TIMEOUT_MS / 50 / 2);
      } finally {
        clearInterval(ticker);
      }
    });
  });

  describe('process limit', () => {
    it('runs jobs over the limit one after another', async () => {
      const instance = runner({ processes: 1 });

      const results = await Promise.all([
        instance.run(await job(fakes.upperCase, { input: 'a' })),
        instance.run(await job(fakes.upperCase, { input: 'b' })),
      ]);

      expect(results).toEqual([
        expect.objectContaining({ outcome: 'success' }),
        expect.objectContaining({ outcome: 'success' }),
      ]);
      expect(instance['usedSlots']).toBe(0);
    });

    it('counts the waiting time in the limit, and a timed-out job never starts', async () => {
      const instance = runner({ timeoutMs: SHORT_TIMEOUT_MS, processes: 1 });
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
    it('kills running processes and refuses waiting jobs', async () => {
      const instance = createRunner({ processes: 1 });

      const busyJob = await job(fakes.busyLoop);
      const waitingJob = await job(fakes.upperCase);
      // Both settle during shutdown: collect them before it starts.
      const outcomes = Promise.allSettled([
        instance.run(busyJob),
        instance.run(waitingJob),
      ]);
      // Let the busy process start before shutting down.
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
      expect(instance['processes'].size).toBe(0);
    });
  });
});
