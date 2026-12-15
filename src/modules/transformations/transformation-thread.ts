import { createReadStream } from 'node:fs';
import { parentPort, workerData } from 'node:worker_threads';

import { LimitedFileWriteStream } from './limited-file-write-stream';
import {
  TransformerErrorCode,
  type Transformer,
  type TransformerResult,
} from './transformer.types';

/**
 * The code that runs inside a worker thread (task 8). `TransformationRunner`
 * starts one thread per job with this file and a `TransformationJob` as
 * `workerData`; the thread runs the transformer and posts one
 * `ThreadReply` back.
 *
 * Keep the imports few and relative: the thread doesn't run the app's
 * module setup, and every import slows its start.
 */

/** Everything a thread needs: plain data only, since it is copied over. */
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
 * What the thread answers.
 *
 * - `done`: the transformer finished with a result (success or a safe
 *   error code).
 * - `crashed`: the transformer threw or broke its contract. Only that fact
 *   crosses the thread: the library's message and stack stay here, so they
 *   can never reach a log or the client (2.0 §1.5).
 */
export type ThreadReply =
  | { kind: 'done'; result: TransformerResult }
  | { kind: 'crashed' };

/** Runs one job; never throws. Exported for unit tests. */
export async function runJob(job: TransformationJob): Promise<ThreadReply> {
  const output = new LimitedFileWriteStream(job.outputPath, job.maxOutputBytes);
  try {
    const transformer = loadTransformer(job);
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

function tooLarge(): ThreadReply {
  return {
    kind: 'done',
    result: { outcome: 'error', code: TransformerErrorCode.PAYLOAD_TOO_LARGE },
  };
}

/**
 * Loads `modulePath` and returns its export for the job's direction. The
 * path comes from the registry (our own code), never from the client.
 */
function loadTransformer(job: TransformationJob): Transformer<unknown> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const exports = require(job.modulePath) as Record<string, unknown>;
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

/** The `workerData` the runner passes: the job under a fixed key. */
export interface ThreadData {
  transformationJob: TransformationJob;
}

// Started by the runner: run the job and answer once. A plain import (a
// unit test, some other thread) does nothing.
const data = workerData as Partial<ThreadData> | null;
if (parentPort && data?.transformationJob) {
  const port = parentPort;
  void runJob(data.transformationJob).then((reply) => port.postMessage(reply));
}
