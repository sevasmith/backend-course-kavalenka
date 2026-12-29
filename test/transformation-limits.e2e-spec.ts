import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import { TokenService } from '../src/modules/auth/token.service';
import { TransformationRunner } from '../src/modules/transformations/transformation-runner';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The two limits of the transformation runner over HTTP: the heap of a
 * worker process (413) and the number of waiting jobs (503).
 *
 * Nothing is replaced: the limits come from the environment, as in
 * production, and a real process with a small heap runs out of memory on a
 * YAML file that is valid and well under its size limit.
 */
const DB_NAME = 'app_e2e_transformation_limits';
const TRUSTED_ORIGIN = 'https://app.example.com';

/** Enough to start the process with ts-node, far too little for the file. */
const HEAP_MB = 256;

/** 3 MiB of the shape that costs the YAML parser the most memory. */
const HEAVY_YAML = '- a: 1\n'.repeat((3 * 1024 * 1024) / 7);

describe('Transformation runner limits (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let tmpRoot: string;
  let userId: string;
  let logLines: string[];

  const insertUser = async (email: string): Promise<string> => {
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', 'active') RETURNING id`,
      [email],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    tmpRoot = join(
      mkdtempSync(join(tmpdir(), 'transformation-limits-e2e-')),
      'area',
    );
    db = await createTestDatabase(DB_NAME);
    const adminId = await insertUser('admin@transformation-limits.e2e.test');
    userId = await insertUser('user@transformation-limits.e2e.test');

    ({ app } = await createTestApp({
      POSTGRES_DB: DB_NAME,
      RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
      TRUSTED_ORIGINS: TRUSTED_ORIGIN,
      TRANSFORMATION_TMP_DIR: tmpRoot,
      TRANSFORMATION_WORKER_POOL_SIZE: '1',
      TRANSFORMATION_MAX_WAITING: '0',
      TRANSFORMATION_WORKER_MAX_HEAP_MB: String(HEAP_MB),
      THROTTLE_GLOBAL_LIMIT: '1000',
    }));
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(join(tmpRoot, '..'), { recursive: true, force: true });
  });

  beforeEach(async () => {
    await db.query(`DELETE FROM transformations`);
    logLines = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logLines.push(args.map(String).join(' '));
        });
    }
  });

  afterEach(() => jest.restoreAllMocks());

  const convert = (content: string, filename: string) =>
    request(app.getHttpServer())
      .post('/api/convert')
      .set('Cookie', `access_token=${app.get(TokenService).signAccess(userId)}`)
      .field('targetFormat', 'json')
      .attach('file', Buffer.from(content), {
        filename,
        contentType: 'application/octet-stream',
      });

  const history = (): Promise<
    { status: string; error_code: string | null }[]
  > =>
    db.query(
      `SELECT status, error_code FROM transformations ORDER BY created_at, id`,
    );

  const auditLines = () =>
    logLines.filter((line) => line.startsWith('transformation.attempt '));

  const expectEmptyTempArea = () => {
    expect(existsSync(tmpRoot)).toBe(true);
    expect(readdirSync(tmpRoot)).toEqual([]);
  };

  it('413 for a file that needs more memory than a process may use', async () => {
    const res = await convert(HEAVY_YAML, 'heavy.yaml');

    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      statusCode: 413,
      code: 'payload_too_large',
      message:
        'The file needs too much memory to convert: send a smaller or simpler file',
    });
    expect(await history()).toEqual([
      { status: 'error', error_code: 'payload_too_large' },
    ]);
    expect(auditLines()).toEqual([
      expect.stringContaining('payload_too_large'),
    ]);
    // V8's own text (addresses, a stack) stays out of the log.
    expect(logLines.join('\n')).not.toMatch(/heap|FATAL|mark-compact/i);
    expectEmptyTempArea();
  }, 40_000);

  it('503 over the waiting limit, and the next request is served again', async () => {
    const runner = app.get(TransformationRunner);
    // `then` sends the request; it holds the only slot for a while.
    const running = convert(HEAVY_YAML, 'heavy.yaml').then((res) => res.status);
    while (runner['processes'].size === 0) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }

    const refused = await convert('a\n1\n', 'data.csv');

    expect(refused.status).toBe(503);
    expect(refused.body).toMatchObject({
      statusCode: 503,
      code: 'service_unavailable',
    });
    // It was refused while the first one was still running.
    expect(runner['processes'].size).toBe(1);
    // Only the running attempt still has a folder.
    expect(readdirSync(tmpRoot)).toHaveLength(1);
    expect(await history()).toEqual([
      { status: 'error', error_code: 'service_unavailable' },
    ]);
    expect(auditLines()).toEqual([
      expect.stringContaining('service_unavailable'),
    ]);

    expect(await running).toBe(413);
    // Before the next request: a success deletes its folder only when the
    // response has been sent.
    expectEmptyTempArea();
    expect((await convert('a\n1\n', 'data.csv')).status).toBe(200);
  }, 40_000);
});
