import { createReadStream } from 'node:fs';

import { LimitedFileWriteStream } from './limited-file-write-stream';
import {
  TransformerErrorCode,
  type Transformer,
  type TransformerResult,
} from './transformer.types';

/**
 * The code that runs inside a worker process (2.2, task 8).
 * `TransformationRunner` starts one process per job with this file and
 * sends it a `TransformationJob`; the process runs the transformer and
 * sends one `ProcessReply` back.
 *
 * Keep the imports few and relative: the process doesn't run the app's
 * module setup, and every import slows its start.
 */

/** Everything the process needs: plain data only, it is sent as JSON. */
export interface TransformationJob {
  /** The file that exports the transformer (`Transformer.modulePath`). */
  modulePath: string;
  source: string;
  target: string;
  /** The upload in the attempt's temporary folder. */
  inputPath: string;
  /** Where the result goes, in the same folder. */
  outputPath: string;
  /** The operation's result limit, bytes (→ 413). */
  maxOutputBytes: number;
  /** The operation's validated parameters. */
  params: unknown;
}

/**
 * What the process answers.
 *
 * - `done`: the transformer finished with a result (success or a safe
 *   error code).
 * - `unavailable`: the transformer's file could not be loaded, so its
 *   library (e.g. `sharp`'s native binary) is missing or broken on this
 *   server. No file was read: the service, not the request, is at fault
 *   (→ 503, 2.2 §1.4).
 * - `crashed`: the transformer threw or broke its contract. Only that fact
 *   leaves the process: the library's message and stack stay here, so they
 *   can never reach a log or the client (2.0 §1.5).
 */
export type ProcessReply =
  | { kind: 'done'; result: TransformerResult }
  | { kind: 'unavailable' }
  | { kind: 'crashed' };

/** Runs one job; never throws. Exported for unit tests. */
export async function runJob(job: TransformationJob): Promise<ProcessReply> {
  let exports: Record<string, unknown>;
  try {
    exports = loadModule(job.modulePath);
  } catch {
    return { kind: 'unavailable' };
  }

  const output = new LimitedFileWriteStream(job.outputPath, job.maxOutputBytes);
  try {
    const transformer = findTransformer(exports, job);
    const input = createReadStream(job.inputPath);
    const result = await transformer.transform(input, job.params, output, {
      maxOutputBytes: job.maxOutputBytes,
    });

    // A result over the limit is the operation's 413, whatever the
    // transformer made of the failed write.
    if (output.limitExceeded) {
      return tooLarge();
    }
    // `success` promises a complete file: the output must be ended and
    // flushed, or the response could send a partial result.
    if (result.outcome === 'success' && !output.writableFinished) {
      return { kind: 'crashed' };
    }
    return { kind: 'done', result };
  } catch {
    return output.limitExceeded ? tooLarge() : { kind: 'crashed' };
  } finally {
    output.destroy();
  }
}

function tooLarge(): ProcessReply {
  return {
    kind: 'done',
    result: { outcome: 'error', code: TransformerErrorCode.PAYLOAD_TOO_LARGE },
  };
}

/**
 * Loads the transformer's file and, with it, its libraries. The path comes
 * from the registry (our own code), never from the client.
 *
 * A throw here happens before any file is read: a library that can't load
 * (e.g. `sharp` without its native binary for this system) throws on
 * `require`. That is told apart from a transformer that fails on a file:
 * the first is the server's state (503), the second a crash (500).
 */
function loadModule(modulePath: string): Record<string, unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(modulePath) as Record<string, unknown>;
}

/**
 * The export for the job's direction. A loaded file without it is our bug
 * (the registry and the file disagree), so it stays a crash.
 */
function findTransformer(
  exports: Record<string, unknown>,
  job: TransformationJob,
): Transformer<unknown> {
  const transformer = Object.values(exports).find(
    (value): value is Transformer<unknown> =>
      typeof value === 'object' &&
      value !== null &&
      (value as Transformer<unknown>).source === job.source &&
      (value as Transformer<unknown>).target === job.target &&
      typeof (value as Transformer<unknown>).transform === 'function',
  );
  if (!transformer) {
    throw new Error('The module exports no transformer for this direction');
  }
  return transformer;
}

// Started by the runner: wait for the job, run it and answer once. A plain
// import (a unit test) does nothing.
if (require.main === module) {
  // The app is gone and nobody will kill this process any more. SIGKILL,
  // because a normal exit can wait for the library's native threads.
  process.once('disconnect', () => process.kill(process.pid, 'SIGKILL'));
  process.once('message', (job: TransformationJob) => {
    void runJob(job).then((reply) => process.send?.(reply));
  });
}
