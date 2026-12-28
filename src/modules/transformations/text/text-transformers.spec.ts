import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';

import { runJob } from '../transformation-process';
import { ResultTooLargeError } from '../limited-file-write-stream';
import { TransformationType } from '../transformation.types';
import type { Transformer, TransformerResult } from '../transformer.types';
import {
  TEXT_TRANSFORMERS,
  csvToJson,
  csvToXml,
  csvToYaml,
  jsonToCsv,
  jsonToXml,
  jsonToYaml,
  xmlToCsv,
  xmlToJson,
  xmlToYaml,
  yamlToCsv,
  yamlToJson,
  yamlToXml,
} from './text-transformers';
import * as xmlFormat from './xml-format';
import * as yamlFormat from './yaml-format';

const XML_DECLARATION = '<?xml version="1.0" encoding="UTF-8"?>\n';

/** The same table in every format, as our writers produce it. */
const SAMPLE = {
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

/** An output stream that keeps what was written. */
function sink(): { output: Writable; text: () => string } {
  const chunks: Buffer[] = [];
  const output = new Writable({
    write(chunk: Buffer, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  return { output, text: () => Buffer.concat(chunks).toString('utf8') };
}

/** The 2.1 result limit (50 MiB). */
const RESULT_LIMIT = 50 * 1024 * 1024;

async function run(
  transformer: Transformer<unknown>,
  input: string | Buffer,
  maxOutputBytes = RESULT_LIMIT,
): Promise<{ result: TransformerResult; text: string }> {
  const { output, text } = sink();
  const result = await transformer.transform(
    Readable.from([Buffer.from(input)]),
    {},
    output,
    { maxOutputBytes },
  );
  return { result, text: text() };
}

describe('text transformers', () => {
  it('has the 12 directions of task.md, in its order, with no duplicate', () => {
    expect(TEXT_TRANSFORMERS.map((t) => `${t.source}->${t.target}`)).toEqual([
      'csv->json',
      'csv->xml',
      'csv->yaml',
      'json->csv',
      'json->xml',
      'json->yaml',
      'xml->csv',
      'xml->json',
      'xml->yaml',
      'yaml->csv',
      'yaml->json',
      'yaml->xml',
    ]);
  });

  it.each(TEXT_TRANSFORMERS.map((t) => [`${t.source} → ${t.target}`, t]))(
    '%s is a file transformer loadable from its own module',
    (_, transformer) => {
      expect(transformer.type).toBe(TransformationType.FILE);
      expect(transformer.modulePath).toBe(
        require.resolve('./text-transformers'),
      );
    },
  );

  describe('the table directions', () => {
    it.each<[Transformer<unknown>, string, string]>([
      [csvToJson, SAMPLE.csv, SAMPLE.json],
      [csvToXml, SAMPLE.csv, SAMPLE.xml],
      [csvToYaml, SAMPLE.csv, SAMPLE.yaml],
      [jsonToCsv, SAMPLE.json, SAMPLE.csv],
      [jsonToYaml, SAMPLE.json, SAMPLE.yaml],
      [xmlToCsv, SAMPLE.xml, SAMPLE.csv],
      [yamlToCsv, SAMPLE.yaml, SAMPLE.csv],
      [yamlToJson, SAMPLE.yaml, SAMPLE.json],
    ])(
      '%#: converts the sample table',
      async (transformer, input, expected) => {
        const { result, text } = await run(transformer, input);
        expect(text).toBe(expected);
        expect(result).toMatchObject({
          outcome: 'success',
          size: Buffer.byteLength(expected),
        });
      },
    );
  });

  describe('the tree directions', () => {
    const xml =
      XML_DECLARATION + '<book id="7">\n  <title>Ünïcode ✓</title>\n</book>\n';
    const json =
      '{\n  "book": {\n    "title": "Ünïcode ✓",\n    "@id": "7"\n  }\n}';
    const yaml = 'book:\n  title: Ünïcode ✓\n  "@id": "7"\n';

    it('XML → JSON and XML → YAML use @ and #text', async () => {
      expect((await run(xmlToJson, xml)).text).toBe(json);
      expect((await run(xmlToYaml, xml)).text).toBe(yaml);
    });

    it('JSON → XML and YAML → XML give the document back', async () => {
      expect((await run(jsonToXml, json)).text).toBe(
        XML_DECLARATION +
          '<book id="7">\n  <title>Ünïcode ✓</title>\n</book>\n',
      );
      expect((await run(yamlToXml, yaml)).text).toBe(
        XML_DECLARATION +
          '<book id="7">\n  <title>Ünïcode ✓</title>\n</book>\n',
      );
    });

    it('JSON → YAML keeps the data types', async () => {
      const { text } = await run(
        jsonToYaml,
        '{"n":1,"b":true,"z":null,"s":"001"}',
      );
      expect(text).toBe('n: 1\nb: true\nz: null\ns: "001"\n');
    });

    it('a JSON array goes into <root> with <item> elements', async () => {
      const { text } = await run(jsonToXml, '[1,2]');
      expect(text).toBe(
        XML_DECLARATION +
          '<root>\n  <item>1</item>\n  <item>2</item>\n</root>\n',
      );
    });
  });

  it.each([
    ['csv', 'application/json', 'json', csvToJson],
    ['json', 'text/csv; charset=utf-8', 'csv', jsonToCsv],
    ['json', 'application/xml; charset=utf-8', 'xml', jsonToXml],
    ['json', 'application/yaml', 'yaml', jsonToYaml],
  ] as const)(
    'a %s source gives Content-Type %s and .%s',
    async (source, contentType, extension, transformer) => {
      const { result } = await run(transformer, SAMPLE[source]);
      expect(result).toEqual({
        outcome: 'success',
        contentType,
        extension,
        size: expect.any(Number) as number,
      });
    },
  );

  describe('returns bad_request without a result, never throws', () => {
    it.each<[string, Transformer<unknown>, string | Buffer]>([
      ['an empty file', csvToJson, ''],
      ['invalid UTF-8', csvToJson, Buffer.from([0x61, 0x0a, 0xff, 0x0a])],
      ['a CSV row with another field count', csvToJson, 'a,b\n1\n'],
      ['broken JSON', jsonToYaml, '{"a":'],
      ['a duplicate JSON key', jsonToYaml, '{"a":1,"a":2}'],
      ['nested JSON → CSV', jsonToCsv, '[{"a":{"b":1}}]'],
      [
        'an XXE payload',
        xmlToJson,
        '<!DOCTYPE x [<!ENTITY e SYSTEM "file:///etc/passwd">]><x>&e;</x>',
      ],
      ['XML → CSV in another shape', xmlToCsv, '<table><r>1</r></table>'],
      ['an unsafe YAML tag', yamlToJson, 'a: !!js/function "f() {}"'],
      ['YAML keys a CSV row lacks', yamlToCsv, '- a: 1\n- b: 2\n'],
      ['a JSON key that is not an XML name', jsonToXml, '{"a b":1}'],
    ])('%s', async (_, transformer, input) => {
      const { result, text } = await run(transformer, input);
      expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
      expect(text).toBe('');
    });
  });

  it('throws an unexpected output error instead of hiding it', async () => {
    const failure = new Error('disk is full');
    const output = new Writable({
      write(_chunk, _encoding, callback) {
        callback(failure);
      },
    });
    await expect(
      csvToJson.transform(
        Readable.from([Buffer.from(SAMPLE.csv)]),
        {},
        output,
        {
          maxOutputBytes: RESULT_LIMIT,
        },
      ),
    ).rejects.toBe(failure);
  });

  describe('a small input that expands past the result limit', () => {
    // 100 column names of 1000 characters and 1000 empty rows: a 200 KB
    // CSV. JSON, YAML and XML repeat every name in every row: ~100 MB, far
    // over a 1 MiB limit. (The same shape at 6 MiB made a ~6 GB result:
    // a 400 after 1.5 GB of memory before the fix.)
    const header = Array.from({ length: 100 }, (_, i) =>
      String(i).padEnd(1000, 'x'),
    ).join(',');
    const csvBomb = `${header}\n${`${','.repeat(99)}\n`.repeat(1000)}`;
    const MIB = 1024 * 1024;

    afterEach(() => jest.restoreAllMocks());

    it.each([
      [csvToXml, xmlFormat, 'writeXml'],
      [csvToYaml, yamlFormat, 'writeYaml'],
    ] as const)(
      'CSV → %#: payload_too_large without running the writer',
      async (transformer, format, writer) => {
        const write = jest.spyOn(format, writer as never);
        const { result, text } = await run(transformer, csvBomb, MIB);

        expect(result).toEqual({
          outcome: 'error',
          code: 'payload_too_large',
        });
        expect(text).toBe('');
        expect(write).not.toHaveBeenCalled();
      },
    );

    it('(control) the writer spy sees a call when the result fits', async () => {
      const write = jest.spyOn(yamlFormat, 'writeYaml');
      await run(csvToYaml, SAMPLE.csv, MIB);
      expect(write).toHaveBeenCalledTimes(1);
    });

    it('CSV → JSON: payload_too_large, never writing past the limit', async () => {
      const { result, text } = await run(csvToJson, csvBomb, MIB);

      expect(result).toEqual({ outcome: 'error', code: 'payload_too_large' });
      expect(text.length).toBeLessThanOrEqual(MIB);
    });

    it('YAML aliases: one 2 MiB value used 40 times → payload_too_large', async () => {
      const yaml = `a: &a ${'x'.repeat(2 * 1024 * 1024)}\nb: [${Array(40).fill('*a').join(', ')}]\n`;

      for (const transformer of [yamlToJson, yamlToXml]) {
        expect((await run(transformer, yaml)).result).toEqual({
          outcome: 'error',
          code: 'payload_too_large',
        });
      }
      // The same file is fine under a large enough limit.
      expect(
        (await run(yamlToJson, yaml, 100 * 1024 * 1024)).result,
      ).toMatchObject({ outcome: 'success' });
    });

    it('YAML aliases → CSV: checks the table too', async () => {
      const yaml = `- &a {v: ${'x'.repeat(1024 * 1024)}}\n${'- *a\n'.repeat(60)}`;

      expect((await run(yamlToCsv, yaml)).result).toEqual({
        outcome: 'error',
        code: 'payload_too_large',
      });
    });

    it('counts only what every format writes: a result at the limit passes', async () => {
      const csv = 'a\r\nxyz\r\n';
      // Lower bound: "a" + "xyz" = 4 bytes; the CSV itself is 8.
      expect((await run(jsonToCsv, '[{"a":"xyz"}]', 8)).result).toMatchObject({
        outcome: 'success',
        size: Buffer.byteLength(csv),
      });
      expect((await run(jsonToCsv, '[{"a":"xyz"}]', 3)).result).toEqual({
        outcome: 'error',
        code: 'payload_too_large',
      });
    });
  });

  describe('streaming', () => {
    const ROWS = 20_000;
    /** Several output chunks, with characters of 1 to 4 bytes. */
    const records = Array.from({ length: ROWS }, (_, i) => ({
      id: String(i),
      note: `é, "${i}" 😀`,
    }));
    const csv = `id,note\r\n${records
      .map(({ id, note }) => `${id},"${note.replaceAll('"', '""')}"\r\n`)
      .join('')}`;
    const json = JSON.stringify(records, null, 2);
    const jsonWithLastNote = (note: string) =>
      JSON.stringify([...records, { id: 'last', note }]);

    /** Runs with a limited output, as the real one; keeps the streams. */
    async function runStreams(
      transformer: Transformer<unknown>,
      content: string,
      maxOutputBytes = RESULT_LIMIT,
    ) {
      const data = Buffer.from(content);
      // An odd size, so characters are cut between chunks.
      const input = Readable.from(
        Array.from({ length: Math.ceil(data.length / 9973) }, (_, i) =>
          data.subarray(i * 9973, (i + 1) * 9973),
        ),
      );
      const chunks: Buffer[] = [];
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(chunk);
          // Slower than the parser, as a disk is.
          setImmediate(callback);
        },
      });
      const result = await transformer.transform(input, {}, output, {
        maxOutputBytes,
      });
      return { result, input, output, written: Buffer.concat(chunks), chunks };
    }

    it.each([
      ['CSV → JSON', csvToJson, csv, json],
      ['JSON → CSV', jsonToCsv, json, csv],
    ])(
      '%s: writes in chunks, with the same bytes as one text',
      async (_, transformer, input, expected) => {
        const { result, written, chunks } = await runStreams(
          transformer,
          input,
        );
        expect(written.equals(Buffer.from(expected))).toBe(true);
        expect(result).toMatchObject({
          outcome: 'success',
          size: written.length,
        });
        expect(chunks.length).toBeGreaterThan(3);
        // Batched: not a write per row either.
        expect(chunks.length).toBeLessThan(100);
      },
    );

    const badCsv = `${csv}only-one-field\r\n`;
    const loneSurrogate = jsonWithLastNote('\ud83d');

    it.each([
      ['a bad CSV row', csvToJson, badCsv],
      ['a lone surrogate in a CSV cell', jsonToCsv, loneSurrogate],
    ])(
      '%s at the end: bad_request after some output, both streams closed',
      async (_, transformer, content) => {
        const { result, input, output, written } = await runStreams(
          transformer,
          content,
        );
        expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
        // Really the late case: a part was already written.
        expect(written.length).toBeGreaterThan(0);
        expect(input.destroyed).toBe(true);
        expect(output.destroyed).toBe(true);
        expect(output.writableFinished).toBe(false);
      },
    );

    it.each([
      ['a bad CSV row', csvToJson, badCsv],
      ['a lone surrogate in a CSV cell', jsonToCsv, loneSurrogate],
    ])(
      '%s after the result limit: still bad_request, not payload_too_large',
      async (_, transformer, content) => {
        // Two chunks less than the CSV, so the limit is crossed well before
        // the bad data, but still over the lower bound of the size (which
        // counts no quotes and line breaks and is checked first).
        const limit = Buffer.byteLength(csv) - 2 * 64 * 1024;
        const { result } = await runStreams(transformer, content, limit);
        expect(result).toEqual({ outcome: 'error', code: 'bad_request' });
      },
    );

    it.each([
      ['CSV → JSON', csvToJson, csv, json],
      ['JSON → CSV', jsonToCsv, json, csv],
    ])(
      '%s: a result one byte over the limit is payload_too_large, at the limit it passes',
      async (_, transformer, content, expected) => {
        const size = Buffer.byteLength(expected);
        const over = await runStreams(transformer, content, size - 1);
        expect(over.result).toEqual({
          outcome: 'error',
          code: 'payload_too_large',
        });
        expect(over.written.length).toBeGreaterThan(0);
        expect(over.written.length).toBeLessThan(size);
        expect(over.input.destroyed).toBe(true);
        expect(over.output.destroyed).toBe(true);

        const exact = await runStreams(transformer, content, size);
        expect(exact.result).toMatchObject({ outcome: 'success', size });
      },
    );

    it('CSV → JSON: stops reading while the output is stuck', async () => {
      const TOTAL = 1000;
      let read = 0;
      const input = Readable.from(
        (function* () {
          yield Buffer.from('id,note\r\n');
          for (; read < TOTAL; read += 1) {
            yield Buffer.from('1,some text\r\n'.repeat(700)); // ~9 KB
          }
        })(),
      );
      // Takes the first chunk and never finishes it.
      const output = new Writable({ write: () => undefined });
      const transforming = csvToJson.transform(input, {}, output, {
        maxOutputBytes: RESULT_LIMIT,
      });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(read).toBeGreaterThan(0);
      expect(read).toBeLessThan(50);

      const failure = new Error('disk is gone');
      output.destroy(failure);
      await expect(transforming).rejects.toBe(failure);
      expect(input.destroyed).toBe(true);
    });

    it.each([
      ['CSV → JSON', csvToJson, csv],
      ['JSON → CSV', jsonToCsv, json],
    ])(
      '%s: a write error after some output is thrown and closes the input',
      async (_, transformer, content) => {
        const failure = new Error('disk is full');
        let writes = 0;
        const input = Readable.from([Buffer.from(content)]);
        const output = new Writable({
          write(_chunk, _encoding, callback) {
            writes += 1;
            setImmediate(callback, writes > 2 ? failure : null);
          },
        });
        await expect(
          transformer.transform(input, {}, output, {
            maxOutputBytes: RESULT_LIMIT,
          }),
        ).rejects.toBe(failure);
        expect(writes).toBe(3);
        expect(input.destroyed).toBe(true);
      },
    );

    it('reports the limit of the output stream itself as payload_too_large', async () => {
      const output = new Writable({
        write(_chunk, _encoding, callback) {
          callback(new ResultTooLargeError(1));
        },
      });
      await expect(
        csvToJson.transform(Readable.from([Buffer.from(csv)]), {}, output, {
          maxOutputBytes: RESULT_LIMIT,
        }),
      ).resolves.toEqual({ outcome: 'error', code: 'payload_too_large' });
    });
  });

  describe('in the worker (runJob)', () => {
    let dir: string;

    beforeEach(async () => {
      dir = await mkdtemp(path.join(os.tmpdir(), 'text-transformers-'));
      await writeFile(path.join(dir, 'input'), SAMPLE.csv);
    });

    afterEach(async () => {
      await rm(dir, { recursive: true, force: true });
    });

    const job = (maxOutputBytes: number) => ({
      modulePath: csvToXml.modulePath,
      source: 'csv',
      target: 'xml',
      inputPath: path.join(dir, 'input'),
      outputPath: path.join(dir, 'output'),
      maxOutputBytes,
      params: {},
    });

    it('loads the direction from modulePath and writes the file', async () => {
      await expect(runJob(job(1024))).resolves.toMatchObject({
        kind: 'done',
        result: { outcome: 'success', extension: 'xml' },
      });
      expect(await readFile(path.join(dir, 'output'), 'utf8')).toBe(SAMPLE.xml);
    });

    it('returns payload_too_large for a result over the limit', async () => {
      await expect(runJob(job(10))).resolves.toEqual({
        kind: 'done',
        result: { outcome: 'error', code: 'payload_too_large' },
      });
    });

    it('a bad last row: bad_request, even though a part is on the disk', async () => {
      await writeFile(
        path.join(dir, 'input'),
        `a,b\n${'1,some text\n'.repeat(20_000)}1\n`,
      );
      await expect(
        runJob({ ...job(RESULT_LIMIT), target: 'json' }),
      ).resolves.toEqual({
        kind: 'done',
        result: { outcome: 'error', code: 'bad_request' },
      });
      // The attempt's folder, this file included, is deleted by the service.
      const partial = await readFile(path.join(dir, 'output'), 'utf8');
      expect(partial.length).toBeGreaterThan(0);
      expect(() => JSON.parse(partial) as unknown).toThrow(SyntaxError);
    });
  });
});
