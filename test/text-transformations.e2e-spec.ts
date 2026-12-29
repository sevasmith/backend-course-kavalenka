import {
  existsSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Logger } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import request from 'supertest';
import { DataSource } from 'typeorm';

import type { ConfigService } from '../src/core/config/config.service';
import { TokenService } from '../src/modules/auth/token.service';
import type { TransformationJob } from '../src/modules/transformations/transformation-process';
import { TransformationRunner } from '../src/modules/transformations/transformation-runner';
import type { TransformerResult } from '../src/modules/transformations/transformer.types';
import { createTestApp } from './create-test-app';
import { createTestDatabase, dropTestDatabase } from './test-database';

/**
 * The error mapping of `POST /api/convert` end to end (2.1 §1.4, plan
 * task 13): every status the route can answer with, its `code`, and that no
 * error body carries the file's contents, a path, the JWT, a cookie or a
 * stack.
 *
 * The real app, with small input and result limits so the 413 cases need
 * only a few KiB. Two switches stand in for failures a test can't cause
 * from outside: a runner with a 1 ms limit (the real process is started and
 * killed, so the 504 path is the real one, only without waiting 30 s),
 * and the temporary area's root moved away (503). The history 503 renames
 * the `transformations` table for one request.
 *
 * It also runs every one of the 12 directions over HTTP with exact output,
 * headers and a history row, plus the cases that only show end to end:
 * `001` and quoted CSV fields surviving a round trip, a BOM dropped and
 * Unicode kept, and the formats list (plan task 16).
 *
 * It also checks the audit log (2.1 §1.5, plan task 14): every Nest log
 * line written during each test is captured, the `transformation.attempt`
 * line must carry the ids, formats, sizes, result, safe code and duration,
 * and no line at all may carry the contents, the original name, the
 * temporary path, the JWT or a cookie.
 */
const DB_NAME = 'app_e2e_text_transformations';
const TRUSTED_ORIGIN = 'https://app.example.com';

/** In the file contents of the broken uploads; must never come back. */
const MARKER = 'TOP-SECRET-MARKER-42';

/** In the original file names; must never reach a log line either. */
const NAME_MARKER = 'secret-original-name-77';

/** Small limits, so the 413 cases are cheap. */
const CSV_MAX_BYTES = 1024;
const OTHER_MAX_BYTES = 2048;
/** More than one 64 KiB output chunk, so a streamed result can fail late. */
const RESULT_MAX_BYTES = 100 * 1024;

/** Repeated in every JSON or XML record: 1 KiB of CSV gives > 64 KiB. */
const LONG_COLUMN = 'c'.repeat(600);

/** The real runner; `timeOut` switches to one with a 1 ms limit. */
class SwitchableRunner {
  timeOut = false;

  constructor(
    private readonly normal: TransformationRunner,
    private readonly fast: TransformationRunner,
  ) {}

  run(job: TransformationJob): Promise<TransformerResult> {
    return (this.timeOut ? this.fast : this.normal).run(job);
  }

  async onModuleDestroy(): Promise<void> {
    await Promise.all([
      this.normal.onModuleDestroy(),
      this.fast.onModuleDestroy(),
    ]);
  }
}

const runnerWithTimeout = (timeoutMs: number) =>
  new TransformationRunner({
    get: (key: string) =>
      ({
        TRANSFORMATION_TIMEOUT_MS: timeoutMs,
        TRANSFORMATION_WORKER_POOL_SIZE: 2,
        TRANSFORMATION_MAX_WAITING: 10,
        TRANSFORMATION_WORKER_MAX_HEAP_MB: 512,
      })[key],
  } as unknown as ConfigService);

interface HistoryRow {
  status: string;
  error_code: string | null;
}

describe('Text transformations error mapping (e2e)', () => {
  let app: NestFastifyApplication;
  let db: DataSource;
  let tmpRoot: string;
  let runner: SwitchableRunner;

  /** Active, `user` role (gets `transformations@convert` at bootstrap). */
  let aliceId: string;
  let blockedId: string;
  /** Active, created after the bootstrap: no role, no permission. */
  let noRoleId: string;

  let emailCounter = 0;
  const insertUser = async (status = 'active'): Promise<string> => {
    emailCounter += 1;
    const rows: { id: string }[] = await db.query(
      `INSERT INTO users (email, password_hash, status)
       VALUES ($1, 'not-a-real-hash', $2) RETURNING id`,
      [`user-${emailCounter}@text-transformations.e2e.test`, status],
    );
    return rows[0].id;
  };

  beforeAll(async () => {
    tmpRoot = join(
      mkdtempSync(join(tmpdir(), 'text-transformations-e2e-')),
      'area',
    );
    runner = new SwitchableRunner(
      runnerWithTimeout(30_000),
      runnerWithTimeout(1),
    );
    db = await createTestDatabase(DB_NAME);
    const adminId = await insertUser();
    aliceId = await insertUser();
    blockedId = await insertUser('blocked');

    ({ app } = await createTestApp(
      {
        POSTGRES_DB: DB_NAME,
        RBAC_BOOTSTRAP_ADMIN_USER_ID: adminId,
        TRUSTED_ORIGINS: TRUSTED_ORIGIN,
        TRANSFORMATION_TMP_DIR: tmpRoot,
        TRANSFORMATION_TEXT_CSV_MAX_BYTES: String(CSV_MAX_BYTES),
        TRANSFORMATION_TEXT_JSON_MAX_BYTES: String(OTHER_MAX_BYTES),
        TRANSFORMATION_TEXT_XML_MAX_BYTES: String(OTHER_MAX_BYTES),
        TRANSFORMATION_TEXT_YAML_MAX_BYTES: String(OTHER_MAX_BYTES),
        TRANSFORMATION_TEXT_RESULT_MAX_BYTES: String(RESULT_MAX_BYTES),
        THROTTLE_GLOBAL_LIMIT: '1000',
      },
      [],
      [{ token: TransformationRunner, value: runner }],
    ));

    noRoleId = await insertUser();
  });

  afterAll(async () => {
    await app?.close();
    await db?.destroy();
    await dropTestDatabase(DB_NAME);
    rmSync(join(tmpRoot, '..'), { recursive: true, force: true });
  });

  /** Every Nest log line (any level) of the current test, with its extra args. */
  let logLines: string[] = [];

  beforeEach(() => {
    logLines = [];
    for (const level of ['log', 'warn', 'error', 'debug', 'verbose'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...args: unknown[]) => {
          logLines.push(args.map(String).join(' '));
        });
    }
  });

  afterEach(() => {
    runner.timeOut = false;
    // Whatever the outcome of the test: nothing private in any log line.
    for (const line of logLines) {
      expect(line).not.toContain(MARKER);
      expect(line).not.toContain(NAME_MARKER);
      expect(line).not.toContain(tmpRoot);
      expect(line).not.toContain(tmpdir());
      expect(line).not.toContain('access_token');
      expect(line).not.toMatch(/eyJ[\w-]+\.[\w-]+\./); // a JWT
      expect(line).not.toMatch(/form-data|Content-Disposition/i); // multipart
    }
    jest.restoreAllMocks();
  });

  // --- helpers --------------------------------------------------------------

  const http = () => request(app.getHttpServer());

  const tokenOf = (userId: string) => app.get(TokenService).signAccess(userId);

  interface Upload {
    content: string | Buffer;
    filename: string;
    contentType?: string;
    fields?: Record<string, string>;
  }

  const convert = (
    userId: string,
    { content, filename, contentType, fields = {} }: Upload,
  ) => {
    let req = http()
      .post('/api/convert')
      .set('Cookie', `access_token=${tokenOf(userId)}`);
    for (const [name, value] of Object.entries(fields)) {
      req = req.field(name, value);
    }
    return req.attach(
      'file',
      Buffer.isBuffer(content) ? content : Buffer.from(content),
      { filename, contentType: contentType ?? 'application/octet-stream' },
    );
  };

  const csvToJson = (content: string) =>
    convert(aliceId, {
      content,
      filename: 'data.csv',
      fields: { targetFormat: 'json' },
    });

  /**
   * The status, the `task.md` code, and nothing private in the body: not
   * the file's marker, the temporary path, the JWT, a cookie or a stack.
   */
  const expectError = (
    res: request.Response,
    status: number,
    code: string,
    userId = aliceId,
  ) => {
    expect(res.status).toBe(status);
    expect(res.body).toMatchObject({ statusCode: status, code });
    expect(res.headers['content-type']).toMatch(/^application\/json/);
    expect(res.headers['content-disposition']).toBeUndefined();

    const body = res.text;
    expect(body).not.toContain(MARKER);
    expect(body).not.toContain(tmpRoot);
    expect(body).not.toContain(tmpdir());
    expect(body).not.toContain(tokenOf(userId));
    expect(body).not.toContain('access_token');
    expect(body).not.toMatch(/\bat .+:\d+:\d+/); // a stack frame
    expect(body).not.toMatch(/stack/i);
  };

  const historyOf = (userId: string): Promise<HistoryRow[]> =>
    db.query(
      `SELECT status, error_code FROM transformations
        WHERE user_id = $1 ORDER BY created_at DESC, id DESC`,
      [userId],
    );

  const latestHistory = async (userId = aliceId) =>
    (await historyOf(userId))[0];

  // --- the happy path, as a baseline ----------------------------------------

  it('converts a valid file (200), so the errors below are the cases', async () => {
    const res = await csvToJson('a,b\n1,2\n');

    expect(res.status).toBe(200);
    expect(res.headers['content-disposition']).toBe(
      'attachment; filename="converted.json"',
    );
    expect(await latestHistory()).toEqual({
      status: 'success',
      error_code: null,
    });
  });

  // --- 200: every direction and the tricky cases (task 16) -----------------

  describe('200 conversions', () => {
    /** Reads any response body as raw bytes, whatever its Content-Type. */
    const rawBody = (res: request.Response): Buffer => res.body as Buffer;
    const binary = (
      res: request.Response,
      callback: (err: Error | null, body: Buffer) => void,
    ) => {
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => chunks.push(chunk));
      res.on('end', () => callback(null, Buffer.concat(chunks)));
    };

    const convertRaw = (upload: Upload) =>
      convert(aliceId, upload).buffer(true).parse(binary);

    const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

    /** The same table in each format, as our writers produce it. */
    const TABLE = {
      csv: 'code,name\r\n001,"Smith, Anna"\r\n',
      json: '[\n  {\n    "code": "001",\n    "name": "Smith, Anna"\n  }\n]',
      yaml: '- code: "001"\n  name: Smith, Anna\n',
      xml:
        XML_DECLARATION +
        '<rows>\n  <row>\n' +
        '    <field name="code">001</field>\n' +
        '    <field name="name">Smith, Anna</field>\n' +
        '  </row>\n</rows>\n',
    };

    /** A document with an attribute: the `@`/`#text` convention. */
    const TREE = {
      xml:
        XML_DECLARATION +
        '<book id="7">\n  <title>Ünïcode ✓</title>\n</book>\n',
      json: '{\n  "book": {\n    "title": "Ünïcode ✓",\n    "@id": "7"\n  }\n}',
      yaml: 'book:\n  title: Ünïcode ✓\n  "@id": "7"\n',
    };

    const CONTENT_TYPE = {
      csv: 'text/csv; charset=utf-8',
      json: 'application/json',
      xml: 'application/xml; charset=utf-8',
      yaml: 'application/yaml',
    };

    type Format = keyof typeof CONTENT_TYPE;

    // All 12 directions of §1.3.3. The table goes through CSV, JSON and
    // YAML; XML ↔ JSON/YAML use the document, XML ↔ CSV `rows/row/field`.
    it.each<[Format, Format, string, string]>([
      ['csv', 'json', TABLE.csv, TABLE.json],
      ['csv', 'xml', TABLE.csv, TABLE.xml],
      ['csv', 'yaml', TABLE.csv, TABLE.yaml],
      ['json', 'csv', TABLE.json, TABLE.csv],
      ['json', 'xml', TREE.json, TREE.xml],
      ['json', 'yaml', TABLE.json, TABLE.yaml],
      ['xml', 'csv', TABLE.xml, TABLE.csv],
      ['xml', 'json', TREE.xml, TREE.json],
      ['xml', 'yaml', TREE.xml, TREE.yaml],
      ['yaml', 'csv', TABLE.yaml, TABLE.csv],
      ['yaml', 'json', TABLE.yaml, TABLE.json],
      ['yaml', 'xml', TREE.yaml, TREE.xml],
    ])('%s → %s', async (source, target, input, expected) => {
      const res = await convertRaw({
        content: input,
        filename: `data.${source}`,
        fields: { targetFormat: target },
      });

      expect(res.status).toBe(200);
      expect(rawBody(res).toString('utf8')).toBe(expected);
      expect(res.headers['content-type']).toBe(CONTENT_TYPE[target]);
      expect(res.headers['content-disposition']).toBe(
        `attachment; filename="converted.${target}"`,
      );
      expect(res.headers['content-length']).toBe(
        String(Buffer.byteLength(expected)),
      );
      expect(await latestHistory()).toEqual({
        status: 'success',
        error_code: null,
      });
    });

    it('accepts .yml as YAML', async () => {
      const res = await convertRaw({
        content: TABLE.yaml,
        filename: 'data.yml',
        fields: { targetFormat: 'csv' },
      });

      expect(res.status).toBe(200);
      expect(rawBody(res).toString('utf8')).toBe(TABLE.csv);
    });

    it('keeps 001, quotes, commas and line breaks in CSV fields (CSV → JSON → CSV)', async () => {
      const csv =
        'id,quote,note\r\n' +
        '001,"He said ""hi""","a, b\r\nsecond line"\r\n' +
        '007,,true\r\n';

      const toJson = await convertRaw({
        content: csv,
        filename: 'data.csv',
        fields: { targetFormat: 'json' },
      });
      expect(toJson.status).toBe(200);
      const records = JSON.parse(rawBody(toJson).toString('utf8')) as unknown;
      // No type casting: `001`, `007`, '' and `true` stay strings.
      expect(records).toEqual([
        { id: '001', quote: 'He said "hi"', note: 'a, b\r\nsecond line' },
        { id: '007', quote: '', note: 'true' },
      ]);

      const back = await convertRaw({
        content: rawBody(toJson),
        filename: 'data.json',
        fields: { targetFormat: 'csv' },
      });
      expect(back.status).toBe(200);
      expect(rawBody(back).toString('utf8')).toBe(csv);
    });

    it('reads Unicode, drops a leading BOM and writes UTF-8 without one', async () => {
      const content = Buffer.concat([
        Buffer.from([0xef, 0xbb, 0xbf]),
        Buffer.from('name,city\nЗоя 😀,Zürich\n'),
      ]);

      const res = await convertRaw({
        content,
        filename: 'data.csv',
        fields: { targetFormat: 'yaml' },
      });

      expect(res.status).toBe(200);
      const body = rawBody(res);
      expect(body.subarray(0, 3)).not.toEqual(Buffer.from([0xef, 0xbb, 0xbf]));
      expect(body.toString('utf8')).toBe('- name: Зоя 😀\n  city: Zürich\n');
    });

    it('lists the directions of §1.3.3 at GET /api/convert/formats', async () => {
      const res = await http()
        .get('/api/convert/formats')
        .set('Cookie', `access_token=${tokenOf(aliceId)}`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual([
        { source: 'csv', target: ['json', 'xml', 'yaml'] },
        { source: 'json', target: ['csv', 'xml', 'yaml'] },
        { source: 'xml', target: ['csv', 'json', 'yaml'] },
        { source: 'yaml', target: ['csv', 'json', 'xml'] },
      ]);
    });

    it('401 on the formats list without a session', async () => {
      expectError(
        await http().get('/api/convert/formats'),
        401,
        'invalid_session',
      );
    });

    it('404 without the /api prefix', async () => {
      const cookie = `access_token=${tokenOf(aliceId)}`;
      const responses = [
        await http().post('/convert').set('Cookie', cookie),
        await http().get('/convert/formats').set('Cookie', cookie),
      ];

      expect(responses.map(({ status }) => status)).toEqual([404, 404]);
    });
  });

  // --- 400 ------------------------------------------------------------------

  describe('400 bad_request', () => {
    it('refuses an empty file', async () => {
      expectError(await csvToJson(''), 400, 'bad_request');
    });

    it('refuses a request without a file', async () => {
      expectError(
        await http()
          .post('/api/convert')
          .set('Cookie', `access_token=${tokenOf(aliceId)}`)
          .field('targetFormat', 'json'),
        400,
        'bad_request',
      );
    });

    it.each([
      ['broken JSON syntax', 'data.json', `{"note":"${MARKER}", `, 'yaml'],
      [
        'a duplicate JSON key',
        'data.json',
        `{"a":"${MARKER}","a":"x"}`,
        'yaml',
      ],
      [
        'XML with an external entity (XXE)',
        'data.xml',
        `<?xml version="1.0"?><!DOCTYPE r [<!ENTITY x SYSTEM "file:///etc/passwd">]><r>&x;${MARKER}</r>`,
        'json',
      ],
      [
        'an unsafe YAML tag',
        'data.yaml',
        `a: !!js/function "${MARKER}"`,
        'json',
      ],
      [
        'a CSV row with a missing field',
        'data.csv',
        `a,b\n${MARKER}\n`,
        'json',
      ],
    ])(
      'refuses %s and records the attempt',
      async (_, filename, content, target) => {
        const res = await convert(aliceId, {
          content,
          filename,
          fields: { targetFormat: target },
        });

        expectError(res, 400, 'bad_request');
        expect(await latestHistory()).toEqual({
          status: 'error',
          error_code: 'bad_request',
        });
      },
    );

    it('refuses invalid UTF-8', async () => {
      const content = Buffer.concat([
        Buffer.from(`a\n${MARKER}`),
        Buffer.from([0xff, 0xfe, 0xc3]),
        Buffer.from('\n'),
      ]);

      expectError(
        await convert(aliceId, {
          content,
          filename: 'data.csv',
          fields: { targetFormat: 'json' },
        }),
        400,
        'bad_request',
      );
    });

    it('refuses a bad last row of a CSV whose result is already partly written', async () => {
      // 150 records are ~90 KB of JSON, so one chunk is on the disk by then.
      const content = `${LONG_COLUMN}\n${'x\n'.repeat(150)}${MARKER},2\n`;

      expectError(await csvToJson(content), 400, 'bad_request');
      expect(await latestHistory()).toEqual({
        status: 'error',
        error_code: 'bad_request',
      });
      expect(readdirSync(tmpRoot)).toEqual([]);
    });

    it('refuses a structure that does not fit the target (nested → CSV)', async () => {
      expectError(
        await convert(aliceId, {
          content: JSON.stringify([{ a: { secret: MARKER } }]),
          filename: 'data.json',
          fields: { targetFormat: 'csv' },
        }),
        400,
        'bad_request',
      );
    });

    it.each([
      ['an unknown field', { targetFormat: 'json', extra: 'x' }],
      ['no targetFormat', {}],
      ['targetFormat equal to the source', { targetFormat: 'csv' }],
      ['save not true/false', { targetFormat: 'json', save: 'yes' }],
    ])('refuses %s, before the library (no history row)', async (_, fields) => {
      const before = (await historyOf(aliceId)).length;

      expectError(
        await convert(aliceId, {
          content: `a\n${MARKER}\n`,
          filename: 'data.csv',
          fields,
        }),
        400,
        'bad_request',
      );
      expect(await historyOf(aliceId)).toHaveLength(before);
    });
  });

  // --- 401 / 403 ------------------------------------------------------------

  describe('401 and 403, before the body is read', () => {
    it('401 without a session', async () => {
      const res = await http()
        .post('/api/convert')
        .field('targetFormat', 'json')
        .attach('file', Buffer.from(`a\n${MARKER}\n`), 'data.csv');

      expectError(res, 401, 'invalid_session');
    });

    it('401 with a broken token', async () => {
      const res = await http()
        .post('/api/convert')
        .set('Cookie', 'access_token=not-a-jwt')
        .field('targetFormat', 'json')
        .attach('file', Buffer.from(`a\n${MARKER}\n`), 'data.csv');

      expectError(res, 401, 'invalid_session');
      expect(res.text).not.toContain('not-a-jwt');
    });

    it('401 for a user who is not active', async () => {
      expectError(
        await convert(blockedId, {
          content: `a\n${MARKER}\n`,
          filename: 'data.csv',
          fields: { targetFormat: 'json' },
        }),
        401,
        'invalid_session',
        blockedId,
      );
    });

    it('403 permission_denied without transformations@convert, even for a broken file', async () => {
      expectError(
        await convert(noRoleId, {
          content: `{"broken": "${MARKER}"`,
          filename: 'data.json',
          fields: { targetFormat: 'yaml' },
        }),
        403,
        'permission_denied',
        noRoleId,
      );
      expect(await historyOf(noRoleId)).toHaveLength(0);
    });

    it('403 permission_denied, not 413, for a file over every limit (the body is never read)', async () => {
      expectError(
        await convert(noRoleId, {
          content: `a\n${`${MARKER}\n`.repeat(200)}`, // > 2 KiB
          filename: 'data.csv',
          fields: { targetFormat: 'json' },
        }),
        403,
        'permission_denied',
        noRoleId,
      );
      expect(await historyOf(noRoleId)).toHaveLength(0);
    });

    it('403 permission_denied on the formats list too', async () => {
      expectError(
        await http()
          .get('/api/convert/formats')
          .set('Cookie', `access_token=${tokenOf(noRoleId)}`),
        403,
        'permission_denied',
        noRoleId,
      );
    });

    it('403 csrf_rejected from an untrusted origin', async () => {
      expectError(
        await csvToJson(`a\n${MARKER}\n`).set('Origin', 'https://evil.example'),
        403,
        'csrf_rejected',
      );
    });
  });

  // --- 413 ------------------------------------------------------------------

  describe('413 payload_too_large', () => {
    it('refuses a CSV over its own input limit', async () => {
      const content = `a\n${`${MARKER}\n`.repeat(60)}`; // > 1 KiB, < 2 KiB

      expectError(await csvToJson(content), 413, 'payload_too_large');
    });

    it('refuses a file over the largest input limit while uploading', async () => {
      const content = JSON.stringify([MARKER.repeat(200)]); // > 2 KiB

      expectError(
        await convert(aliceId, {
          content,
          filename: 'data.json',
          fields: { targetFormat: 'yaml' },
        }),
        413,
        'payload_too_large',
      );
    });

    // JSON is written while the CSV is read; XML is built whole first.
    it.each(['json', 'xml'])(
      'refuses a %s result over the result limit and records it',
      async (targetFormat) => {
        // ~1 KiB of CSV grows past 100 KiB: every record repeats the name.
        const content = `${LONG_COLUMN}\n${'x\n'.repeat(200)}`;

        expectError(
          await convert(aliceId, {
            content,
            filename: 'data.csv',
            fields: { targetFormat },
          }),
          413,
          'payload_too_large',
        );
        expect(await latestHistory()).toEqual({
          status: 'error',
          error_code: 'payload_too_large',
        });
        expect(readdirSync(tmpRoot)).toEqual([]);
      },
    );
  });

  // --- 415 ------------------------------------------------------------------

  describe('415 unsupported_media_type', () => {
    it.each([
      ['an unsupported extension', 'data.txt', undefined, 'json'],
      ['no extension', 'data', undefined, 'json'],
      [
        'a MIME that contradicts the extension',
        'data.csv',
        'image/png',
        'json',
      ],
      ['an unsupported targetFormat', 'data.csv', 'text/csv', 'pdf'],
    ])('refuses %s', async (_, filename, contentType, targetFormat) => {
      expectError(
        await convert(aliceId, {
          content: `a\n${MARKER}\n`,
          filename,
          contentType,
          fields: { targetFormat },
        }),
        415,
        'unsupported_media_type',
      );
    });

    it('refuses a body that is not multipart/form-data', async () => {
      expectError(
        await http()
          .post('/api/convert')
          .set('Cookie', `access_token=${tokenOf(aliceId)}`)
          .set('Content-Type', 'text/csv')
          .send(`a\n${MARKER}\n`),
        415,
        'unsupported_media_type',
      );
    });
  });

  // --- 503 ------------------------------------------------------------------

  describe('503 service_unavailable', () => {
    it('when the temporary area is gone', async () => {
      const moved = `${tmpRoot}-moved`;
      renameSync(tmpRoot, moved);
      try {
        expectError(await csvToJson('a\n1\n'), 503, 'service_unavailable');
      } finally {
        renameSync(moved, tmpRoot);
      }
    });

    it('when the history cannot be written, and no file is sent', async () => {
      await db.query(
        `ALTER TABLE transformations RENAME TO transformations_away`,
      );
      try {
        expectError(await csvToJson('a\n1\n'), 503, 'service_unavailable');
      } finally {
        await db.query(
          `ALTER TABLE transformations_away RENAME TO transformations`,
        );
      }
    });
  });

  // --- 504 ------------------------------------------------------------------

  describe('504 gateway_timeout', () => {
    it('when the transformer does not finish in time, and records it', async () => {
      runner.timeOut = true;

      expectError(await csvToJson('a\n1\n'), 504, 'gateway_timeout');
      expect(await latestHistory()).toEqual({
        status: 'error',
        error_code: 'gateway_timeout',
      });
    });
  });

  // --- audit log (task 14) --------------------------------------------------

  describe('audit line', () => {
    /** The `key=value` pairs of each `transformation.attempt` line. */
    const auditLines = (): Record<string, string>[] =>
      logLines
        .filter((line) => line.startsWith('transformation.attempt '))
        .map((line) =>
          Object.fromEntries(
            line
              .split(' ')
              .slice(1)
              .map((pair) => pair.split('=', 2) as [string, string]),
          ),
        );

    /** Matchers for the values that differ on every run. */
    const anInteger = expect.stringMatching(/^\d+$/) as unknown;
    const anId = expect.any(String) as unknown;

    const latestId = async (userId = aliceId): Promise<string> => {
      const rows: { id: string }[] = await db.query(
        `SELECT id FROM transformations
          WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
        [userId],
      );
      return rows[0].id;
    };

    it('logs a success with every field, once', async () => {
      const content = `name\n${MARKER}\n`;
      const res = await convert(aliceId, {
        content,
        filename: `${NAME_MARKER}.csv`,
        fields: { targetFormat: 'json' },
      });
      expect(res.status).toBe(200);

      const lines = auditLines();
      expect(lines).toHaveLength(1);
      expect(lines[0]).toEqual({
        transformationId: await latestId(),
        userId: aliceId,
        type: 'file',
        sourceFormat: 'csv',
        targetFormat: 'json',
        inputSize: String(Buffer.byteLength(content)),
        outputSize: String(Buffer.byteLength(res.text)),
        result: 'success',
        durationMs: anInteger,
        requestId: anId,
      });
    });

    it('logs a library failure with the formats, the id and the safe code', async () => {
      const content = `{"note":"${MARKER}", `;
      await convert(aliceId, {
        content,
        filename: `${NAME_MARKER}.json`,
        fields: { targetFormat: 'yaml' },
      });

      expect(auditLines()).toEqual([
        {
          transformationId: await latestId(),
          userId: aliceId,
          type: 'file',
          sourceFormat: 'json',
          targetFormat: 'yaml',
          inputSize: String(Buffer.byteLength(content)),
          result: 'error',
          errorCode: 'bad_request',
          durationMs: anInteger,
          requestId: anId,
        },
      ]);
    });

    it('logs a timeout with the formats and gateway_timeout', async () => {
      runner.timeOut = true;
      await csvToJson(`a\n${MARKER}\n`);

      expect(auditLines()).toEqual([
        expect.objectContaining({
          transformationId: await latestId(),
          sourceFormat: 'csv',
          targetFormat: 'json',
          result: 'error',
          errorCode: 'gateway_timeout',
        }),
      ]);
    });

    it('leaves out what is unknown at an early refusal (415 by extension)', async () => {
      const content = `a\n${MARKER}\n`;
      await convert(aliceId, {
        content,
        filename: `${NAME_MARKER}.txt`,
        fields: { targetFormat: 'json' },
      });

      // No history row, no direction picked yet: only what was known.
      expect(auditLines()).toEqual([
        {
          userId: aliceId,
          type: 'file',
          inputSize: String(Buffer.byteLength(content)),
          result: 'error',
          errorCode: 'unsupported_media_type',
          durationMs: anInteger,
          requestId: anId,
        },
      ]);
    });

    // Refused before the handler: the guards (403) and Fastify's body
    // parser (415 for a body that is not multipart) never start an attempt.
    it('writes no attempt line for a refusal before the handler', async () => {
      await convert(noRoleId, {
        content: `a\n${MARKER}\n`,
        filename: `${NAME_MARKER}.csv`,
        fields: { targetFormat: 'json' },
      });
      await http()
        .post('/api/convert')
        .set('Cookie', `access_token=${tokenOf(aliceId)}`)
        .set('Content-Type', 'text/csv')
        .send(`a\n${MARKER}\n`);

      expect(auditLines()).toEqual([]);
    });
  });

  it('leaves nothing in the temporary area after all these attempts', () => {
    expect(existsSync(tmpRoot)).toBe(true);
    // Each attempt deletes its own folder in every outcome.
    expect(readdirSync(tmpRoot)).toEqual([]);
  });
});
