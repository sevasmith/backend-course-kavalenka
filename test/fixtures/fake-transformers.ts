import { Readable, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import type {
  Transformer,
  TransformerResult,
} from '../../src/modules/transformations/transformer.types';

/**
 * Fake transformers for the runner tests. They run inside real worker
 * processes, which load this file by its path, the way a real transformer
 * file of 2.1 or 2.2 will be loaded. Lives outside `src`, so it is never
 * built into `dist`.
 */

const base = {
  type: 'file',
  modulePath: __filename,
} as const;

const read = async (input: Readable): Promise<Buffer> => {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
};

const end = (output: Writable, data: Buffer | string): Promise<void> =>
  new Promise((resolve, reject) => {
    output.once('error', reject);
    output.end(data, resolve);
  });

/** Upper-cases the input: a working transformer. */
export const upperCase: Transformer = {
  ...base,
  source: 'lower',
  target: 'upper',
  async transform(input, _params, output): Promise<TransformerResult> {
    const text = (await read(input)).toString('utf8').toUpperCase();
    await end(output, text);
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: Buffer.byteLength(text),
    };
  },
};

/** Echoes the params, to prove they reach the process. */
export const echoParams: Transformer<{ greeting: string }> = {
  ...base,
  source: 'params',
  target: 'echo',
  async transform(input, params, output): Promise<TransformerResult> {
    await read(input);
    await end(output, params.greeting);
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: Buffer.byteLength(params.greeting),
    };
  },
};

/** Rejects the file with a safe code: an expected failure. */
export const rejectsFile: Transformer = {
  ...base,
  source: 'broken',
  target: 'json',
  async transform(input): Promise<TransformerResult> {
    await read(input);
    return { outcome: 'error', code: 'bad_request' };
  },
};

/** Throws like a library with a detailed message. */
export const throwsError: Transformer = {
  ...base,
  source: 'throws',
  target: 'json',
  transform(): Promise<TransformerResult> {
    return Promise.reject(new Error('library secret: /etc/passwd line 3'));
  },
};

/** Spins forever without yielding: only killing the process stops it. */
export const busyLoop: Transformer = {
  ...base,
  source: 'busy',
  target: 'loop',
  transform(): Promise<TransformerResult> {
    for (;;) {
      // A synchronous library stuck on a hostile file.
    }
  },
};

/** Writes far more than any test limit. */
export const writesTooMuch: Transformer = {
  ...base,
  source: 'small',
  target: 'huge',
  async transform(input, _params, output): Promise<TransformerResult> {
    await read(input);
    const chunks = Array.from({ length: 100 }, () => Buffer.alloc(1024, 120));
    await pipeline(Readable.from(chunks), output);
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: 100 * 1024,
    };
  },
};

/** Reports success without ending the output: a broken contract. */
export const forgetsToEnd: Transformer = {
  ...base,
  source: 'half',
  target: 'done',
  async transform(input, _params, output): Promise<TransformerResult> {
    await read(input);
    output.write('partial');
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: 7,
    };
  },
};

/** Answers, but leaves a timer that would keep its process alive. */
export const leavesTimer: Transformer = {
  ...base,
  source: 'leaky',
  target: 'timer',
  async transform(input, _params, output): Promise<TransformerResult> {
    await read(input);
    setInterval(() => undefined, 1000);
    await end(output, 'ok');
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: 2,
    };
  },
};

/** Writes the names of the environment variables its process can see. */
export const listsEnv: Transformer = {
  ...base,
  source: 'env',
  target: 'names',
  async transform(input, _params, output): Promise<TransformerResult> {
    await read(input);
    const names = JSON.stringify(Object.keys(process.env));
    await end(output, names);
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: Buffer.byteLength(names),
    };
  },
};

/** Takes its whole process down, like a crash in native code. */
export const killsItself: Transformer = {
  ...base,
  source: 'segfault',
  target: 'json',
  transform(): Promise<TransformerResult> {
    process.kill(process.pid, 'SIGSEGV');
    return new Promise(() => undefined);
  },
};

/** Keeps every object it makes, until V8 has no heap left and aborts. */
export const fillsHeap: Transformer = {
  ...base,
  source: 'heap',
  target: 'json',
  transform(): Promise<TransformerResult> {
    const kept: object[] = [];
    for (;;) {
      kept.push({ index: kept.length });
    }
  },
};

/** Ends with the same signal as the heap limit, for another reason. */
export const abortsItself: Transformer = {
  ...base,
  source: 'abort',
  target: 'json',
  transform(): Promise<TransformerResult> {
    process.abort();
  },
};

/** Writes far more to stderr than a pipe holds, then succeeds. */
export const floodsStderr: Transformer = {
  ...base,
  source: 'noisy',
  target: 'txt',
  async transform(input, _params, output): Promise<TransformerResult> {
    await read(input);
    // Would wait forever on a full pipe that nobody reads.
    await new Promise<void>((resolve) => {
      process.stderr.write(Buffer.alloc(4 * 1024 * 1024, 120), () => resolve());
    });
    await end(output, 'ok');
    return {
      outcome: 'success',
      contentType: 'text/plain',
      extension: 'txt',
      size: 2,
    };
  },
};
