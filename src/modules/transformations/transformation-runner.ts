import path from 'node:path';
import { Worker } from 'node:worker_threads';

import {
  GatewayTimeoutException,
  Injectable,
  OnModuleDestroy,
  ServiceUnavailableException,
} from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { apiError, ErrorCode } from '@/core/http/api-error';
import type {
  ThreadData,
  ThreadReply,
  TransformationJob,
} from './transformation-thread';
import type { TransformerResult } from './transformer.types';

/**
 * The thread's file next to this one: `.js` in `dist`, `.ts` under Jest.
 * TypeScript can't run in a thread by itself, so for `.ts` the thread
 * loads ts-node (types not checked: Jest and the build already do that)
 * and the `@/` path aliases first.
 */
const THREAD_FILE = path.join(
  __dirname,
  `transformation-thread${path.extname(__filename)}`,
);
const THREAD_EXEC_ARGV = THREAD_FILE.endsWith('.ts')
  ? [
      '--require',
      'ts-node/register/transpile-only',
      '--require',
      'tsconfig-paths/register',
    ]
  : [];

/**
 * The transformer threw, broke its contract, or its thread died. Nothing
 * about the cause is kept: it may hold library details that must never
 * reach a log or the client. The common service records a neutral code.
 */
export class TransformerCrashedError extends Error {
  constructor() {
    super('The transformer failed unexpectedly');
    this.name = 'TransformerCrashedError';
  }
}

/** A job waiting for a free thread; `start` runs it once one is free. */
type Start = () => void;

/**
 * Runs transformers off the main thread with a hard time limit (2.0,
 * task 8; `task.md`: 30 s → 504).
 *
 * Image and document libraries do heavy, synchronous work. On the main
 * thread it would freeze the event loop, and with it every other request.
 * So each job runs in its own worker thread, and the HTTP request simply
 * awaits `run()`.
 *
 * - At most `TRANSFORMATION_WORKER_POOL_SIZE` threads run at once; a job
 *   over that waits in memory for a free one. This is not a job queue:
 *   nothing is stored, and the waiting request is still the client's open
 *   HTTP request.
 * - The time limit counts from the `run()` call, waiting included: the
 *   client waits for both.
 * - On timeout the thread is terminated, which stops even a busy loop, and
 *   `run()` rejects only after it has really stopped. So the caller's
 *   cleanup never races a thread still writing to the temporary files.
 * - A fresh thread per job: nothing (memory, globals, a stuck library)
 *   leaks from one user's file to the next. The price is a short thread
 *   start per job, small next to parsing a file.
 */
@Injectable()
export class TransformationRunner implements OnModuleDestroy {
  private readonly timeoutMs: number;
  private readonly maxThreads: number;

  private activeThreads = 0;
  private readonly waiting: Start[] = [];
  private readonly workers = new Set<Worker>();
  private closing = false;

  constructor(config: ConfigService) {
    this.timeoutMs = config.get('TRANSFORMATION_TIMEOUT_MS');
    this.maxThreads = config.get('TRANSFORMATION_WORKER_POOL_SIZE');
  }

  /**
   * Runs one job and resolves with the transformer's result.
   *
   * Rejects with:
   * - `GatewayTimeoutException` (504 `gateway_timeout`) when the time
   *   limit is over;
   * - `TransformerCrashedError` when the transformer threw or its thread
   *   died;
   * - `ServiceUnavailableException` (503) when the app is shutting down.
   */
  run(job: TransformationJob): Promise<TransformerResult> {
    return new Promise<TransformerResult>((resolve, reject) => {
      let settled = false;
      let worker: Worker | undefined;

      const settle = (finish: () => void) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          finish();
        }
      };

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        settled = true;
        this.removeWaiting(start);
        const stopped = worker ? worker.terminate() : Promise.resolve(0);
        void stopped.finally(() => reject(gatewayTimeout()));
      }, this.timeoutMs);

      const start: Start = () => {
        if (this.closing) {
          this.releaseThread();
          settle(() => reject(shuttingDown()));
          return;
        }

        let reply: ThreadReply | undefined;
        try {
          const data: ThreadData = { transformationJob: job };
          worker = new Worker(THREAD_FILE, {
            workerData: data,
            execArgv: THREAD_EXEC_ARGV,
          });
        } catch {
          this.releaseThread();
          settle(() => reject(new TransformerCrashedError()));
          return;
        }

        const current = worker;
        this.workers.add(current);
        current.once('message', (message: ThreadReply) => {
          reply = message;
          // The answer is in. Stop the thread right away, in case the
          // library left a timer or a handle that keeps it alive.
          void current.terminate();
        });
        // An uncaught error in the thread; `exit` follows and settles.
        current.once('error', () => undefined);
        // Settle only here, once the thread is gone and has released the
        // temporary files.
        current.once('exit', () => {
          this.workers.delete(current);
          this.releaseThread();
          settle(() =>
            reply?.kind === 'done'
              ? resolve(reply.result)
              : reject(new TransformerCrashedError()),
          );
        });
      };

      this.acquireThread(start);
    });
  }

  /** Stops the running threads and refuses the waiting jobs. */
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    for (const start of this.waiting.splice(0)) {
      this.activeThreads += 1;
      start();
    }
    await Promise.all([...this.workers].map((worker) => worker.terminate()));
  }

  private acquireThread(start: Start): void {
    if (this.activeThreads < this.maxThreads) {
      this.activeThreads += 1;
      start();
    } else {
      this.waiting.push(start);
    }
  }

  /** Hands the freed thread to the next waiting job, if any. */
  private releaseThread(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
    } else {
      this.activeThreads -= 1;
    }
  }

  private removeWaiting(start: Start): void {
    const index = this.waiting.indexOf(start);
    if (index !== -1) {
      this.waiting.splice(index, 1);
    }
  }
}

function gatewayTimeout(): GatewayTimeoutException {
  return new GatewayTimeoutException(
    apiError(
      ErrorCode.GATEWAY_TIMEOUT,
      'The transformation did not finish in time',
    ),
  );
}

function shuttingDown(): ServiceUnavailableException {
  return new ServiceUnavailableException(
    apiError(
      ErrorCode.SERVICE_UNAVAILABLE,
      'The transformation service is temporarily unavailable',
    ),
  );
}
