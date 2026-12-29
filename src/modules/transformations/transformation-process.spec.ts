import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import * as fakes from '../../../test/fixtures/fake-transformers';
import { runJob, type TransformationJob } from './transformation-process';
import type { Transformer } from './transformer.types';

/**
 * `runJob` called in-process: the same code the process runs, so Jest can
 * measure its coverage. `transformation-runner.spec.ts` runs it in real
 * processes.
 */
describe('runJob', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'transformation-process-'));
    await writeFile(path.join(dir, 'input'), 'hello');
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const job = (
    transformer: Transformer<never>,
    maxOutputBytes = 1024,
  ): TransformationJob => ({
    modulePath: transformer.modulePath,
    source: transformer.source,
    target: transformer.target,
    inputPath: path.join(dir, 'input'),
    outputPath: path.join(dir, 'output'),
    maxOutputBytes,
    params: {},
  });

  it('answers done with the result of a working transformer', async () => {
    const reply = await runJob(job(fakes.upperCase));

    expect(reply).toMatchObject({
      kind: 'done',
      result: { outcome: 'success', size: 5 },
    });
    expect(await readFile(path.join(dir, 'output'), 'utf8')).toBe('HELLO');
  });

  it('answers done with a safe error code', async () => {
    await expect(runJob(job(fakes.rejectsFile))).resolves.toEqual({
      kind: 'done',
      result: { outcome: 'error', code: 'bad_request' },
    });
  });

  it('answers payload_too_large for a result over the limit', async () => {
    await expect(runJob(job(fakes.writesTooMuch, 10))).resolves.toEqual({
      kind: 'done',
      result: { outcome: 'error', code: 'payload_too_large' },
    });
  });

  it.each([
    ['a thrown error', fakes.throwsError],
    ['success without an ended output', fakes.forgetsToEnd],
  ])('answers crashed for %s', async (_case, transformer) => {
    await expect(runJob(job(transformer))).resolves.toEqual({
      kind: 'crashed',
    });
  });

  it('answers unavailable when the module can not be loaded', async () => {
    const reply = await runJob({
      ...job(fakes.upperCase),
      modulePath:
        require.resolve('../../../test/fixtures/fake-unloadable-transformer'),
    });

    expect(reply).toEqual({ kind: 'unavailable' });
  });

  it('answers crashed when the module lacks the direction', async () => {
    await expect(
      runJob({ ...job(fakes.upperCase), target: 'unknown' }),
    ).resolves.toEqual({ kind: 'crashed' });
  });

  it('answers crashed when the input file is missing', async () => {
    await rm(path.join(dir, 'input'));

    await expect(runJob(job(fakes.upperCase))).resolves.toEqual({
      kind: 'crashed',
    });
  });
});
