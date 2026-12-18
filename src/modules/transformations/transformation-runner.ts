import { fork, type ChildProcess } from 'node:child_process';
import path from 'node:path';

import { Injectable, OnModuleDestroy } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import type { ProcessReply, TransformationJob } from './transformation-process';
import { TransformationErrors } from './transformation-errors';
import type { TransformerResult } from './transformer.types';

/**
 * The process's file next to this one: `.js` in `dist`, `.ts` under Jest.
 * Node can't run our TypeScript by itself, so for `.ts` the process loads
 * ts-node (types not checked: Jest and the build already do that) and the
 * `@/` path aliases first.
 */
const PROCESS_FILE = path.join(
  __dirname,
  `transformation-process${path.extname(__filename)}`,
);
const PROCESS_EXEC_ARGV = PROCESS_FILE.endsWith('.ts')
  ? [
      '--require',
      'ts-node/register/transpile-only',
      '--require',
      'tsconfig-paths/register',
    ]
  : [];

/**
 * The transformer threw, broke its contract, or its process died. Nothing
 * about the cause is kept: it may hold library details that must never
 * reach a log or the client. The common service records a neutral code.
 */
export class TransformerCrashedError extends Error {
  constructor() {
    super('The transformer failed unexpectedly');
    this.name = 'TransformerCrashedError';
  }
}

/** A job waiting for a free slot; `start` runs it once there is one. */
type Start = () => void;

/**
 * Runs transformers outside the app's process with a hard time limit (2.0,
 * task 8 and 2.2, task 8; `task.md`: 30 s → 504).
 *
 * Image and document libraries do heavy work. On the main thread it would
 * freeze the event loop, and with it every other request. So each job runs
 * in its own child process, and the HTTP request simply awaits `run()`.
 *
 * Why a process and not a worker thread: a thread can be stopped only
 * between JavaScript steps. `sharp` draws an SVG in native code, so
 * `worker.terminate()` waited minutes for a small SVG with heavy filters.
 * The operating system can kill a process at any moment.
 *
 * - At most `TRANSFORMATION_WORKER_POOL_SIZE` processes run at once; a job
 *   over that waits in memory for a free slot. This is not a job queue:
 *   nothing is stored, and the waiting request is still the client's open
 *   HTTP request.
 * - The time limit counts from the `run()` call, waiting included: the
 *   client waits for both.
 * - On timeout the process is killed, and `run()` rejects only after it is
 *   gone. So the caller's cleanup never races a process still writing to
 *   the temporary files, and the slot is free for the next job.
 * - A fresh process per job: nothing (memory, globals, a stuck library)
 *   leaks from one user's file to the next, and a crash in native code
 *   can't take the app down. The price is the start of a Node process and
 *   its memory per job.
 */
@Injectable()
export class TransformationRunner implements OnModuleDestroy {
  private readonly timeoutMs: number;
  private readonly maxProcesses: number;

  private usedSlots = 0;
  private readonly waiting: Start[] = [];
  private readonly processes = new Set<ChildProcess>();
  private closing = false;

  constructor(config: ConfigService) {
    this.timeoutMs = config.get('TRANSFORMATION_TIMEOUT_MS');
    this.maxProcesses = config.get('TRANSFORMATION_WORKER_POOL_SIZE');
  }

  /**
   * Runs one job and resolves with the transformer's result.
   *
   * Rejects with:
   * - `GatewayTimeoutException` (504 `gateway_timeout`) when the time
   *   limit is over;
   * - `TransformerCrashedError` when the transformer threw or its process
   *   died;
   * - `ServiceUnavailableException` (503 `service_unavailable`) when the
   *   transformer's library can't be loaded, or the app is shutting down.
   */
  run(job: TransformationJob): Promise<TransformerResult> {
    return new Promise<TransformerResult>((resolve, reject) => {
      let child: ChildProcess | undefined;
      let timedOut = false;

      const timer = setTimeout(() => {
        if (child) {
          // `exit` follows and rejects.
          timedOut = true;
          kill(child);
        } else {
          this.removeWaiting(start);
          reject(TransformationErrors.timeout());
        }
      }, this.timeoutMs);

      const start: Start = () => {
        if (this.closing) {
          clearTimeout(timer);
          this.releaseSlot();
          reject(TransformationErrors.unavailable());
          return;
        }

        let reply: ProcessReply | undefined;
        // Called once the process is gone and has released the temporary
        // files, or when it could not start at all.
        const finish = () => {
          clearTimeout(timer);
          this.releaseSlot();
          if (timedOut) {
            reject(TransformationErrors.timeout());
          } else if (reply?.kind === 'done') {
            resolve(reply.result);
          } else if (reply?.kind === 'unavailable') {
            reject(TransformationErrors.unavailable());
          } else {
            reject(new TransformerCrashedError());
          }
        };

        const current = startProcess();
        if (!current) {
          finish();
          return;
        }
        child = current;
        this.processes.add(current);
        current.once('message', (message: ProcessReply) => {
          reply = message;
          // The answer came in time, so the limit is over: it must not
          // turn the answer into a 504 while the process is still exiting.
          clearTimeout(timer);
          // Stop the process right away: it waits for messages, and the
          // library may have left a timer or a handle.
          kill(current);
        });
        current.once('exit', () => {
          this.processes.delete(current);
          finish();
        });
        current.send(job, (error) => {
          // The process can't get its job, so it would only sit there.
          if (error) {
            kill(current);
          }
        });
      };

      this.acquireSlot(start);
    });
  }

  /** Kills the running processes and refuses the waiting jobs. */
  async onModuleDestroy(): Promise<void> {
    this.closing = true;
    for (const start of this.waiting.splice(0)) {
      this.usedSlots += 1;
      start();
    }
    await Promise.all(
      [...this.processes].map(
        (child) =>
          new Promise<void>((resolve) => {
            child.once('exit', () => resolve());
            kill(child);
          }),
      ),
    );
  }

  private acquireSlot(start: Start): void {
    if (this.usedSlots < this.maxProcesses) {
      this.usedSlots += 1;
      start();
    } else {
      this.waiting.push(start);
    }
  }

  /** Hands the freed slot to the next waiting job, if any. */
  private releaseSlot(): void {
    const next = this.waiting.shift();
    if (next) {
      next();
    } else {
      this.usedSlots -= 1;
    }
  }

  private removeWaiting(start: Start): void {
    const index = this.waiting.indexOf(start);
    if (index !== -1) {
      this.waiting.splice(index, 1);
    }
  }
}

/**
 * Starts a process for one job, or returns `undefined` when the system
 * can't (no memory, too many processes).
 *
 * - `env: {}`: by default a child gets a copy of all our variables, the
 *   JWT keys and the database password included. The libraries in it read
 *   files from strangers and need none of them.
 * - `stdio`: the libraries' own output is dropped, since it may describe
 *   the file. Only the message channel (`ipc`) stays.
 */
function startProcess(): ChildProcess | undefined {
  try {
    const child = fork(PROCESS_FILE, [], {
      execArgv: PROCESS_EXEC_ARGV,
      env: {},
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    // Without a listener an `error` event would crash the app. A process
    // that did start always ends with `exit`, which the runner handles.
    child.on('error', () => undefined);
    return child.pid === undefined ? undefined : child;
  } catch {
    return undefined;
  }
}

/**
 * `SIGKILL` and not the default `SIGTERM`: the system stops the process
 * itself, whatever it is doing, and the process can't ignore it.
 */
function kill(child: ChildProcess): void {
  child.kill('SIGKILL');
}
