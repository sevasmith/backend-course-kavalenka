import { Readable } from 'node:stream';
import { text as readText } from 'node:stream/consumers';

import { TransformerErrorCode } from '../transformer.types';
import { readCsv, writeCsv, type CsvTable } from './csv-format';
import { readJson, writeJson, type JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import {
  recordsToTable,
  tableToRecords,
  tableToXml,
  toXmlDocument,
  xmlToTable,
} from './text-shapes';
import { readXml, writeXml } from './xml-format';
import { readYaml, writeYaml } from './yaml-format';

const file = (text: string): Readable =>
  Readable.from([Buffer.from(text, 'utf8')]);

function expectBadRequest(run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(TextFormatError);
  expect((error as TextFormatError).code).toBe(
    TransformerErrorCode.BAD_REQUEST,
  );
}

const table: CsvTable = {
  columns: ['code', 'name'],
  rows: [
    { code: '001', name: 'Anna' },
    { code: '002', name: '' },
  ],
};

describe('tableToRecords (CSV → JSON/YAML)', () => {
  it('gives an array of objects with string values in header order', () => {
    const records = tableToRecords(table);
    expect(records).toEqual([
      { code: '001', name: 'Anna' },
      { code: '002', name: '' },
    ]);
    expect(Object.keys(records[0])).toEqual(['code', 'name']);
  });

  it('gives [] for a header-only table', () => {
    expect(tableToRecords({ columns: ['a'], rows: [] })).toEqual([]);
  });

  it('keeps a __proto__ column as an ordinary key', () => {
    const [record] = tableToRecords({
      columns: ['__proto__'],
      rows: [Object.fromEntries([['__proto__', 'x']])],
    });
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(Object.keys(record)).toEqual(['__proto__']);
  });
});

describe('recordsToTable (JSON/YAML → CSV)', () => {
  it('takes the columns from the first object and accepts any key order', () => {
    expect(
      recordsToTable([
        { b: 'x', a: 'y' },
        { a: 'z', b: 'w' },
      ]),
    ).toEqual({
      columns: ['b', 'a'],
      rows: [
        { b: 'x', a: 'y' },
        { b: 'w', a: 'z' },
      ],
    });
  });

  it('writes numbers, booleans and null as cell text', () => {
    expect(
      recordsToTable([{ n: 1.5, t: true, f: false, z: null, s: '001' }]).rows,
    ).toEqual([{ n: '1.5', t: 'true', f: 'false', z: '', s: '001' }]);
  });

  it.each<[string, JsonValue]>([
    ['an object', { a: 1 }],
    ['a scalar', 'text'],
    ['null', null],
    ['an empty array', []],
    ['an array of scalars', [1, 2]],
    ['an array with a nested array', [[{ a: 1 }]]],
    ['a nested object', [{ a: { b: 1 } }]],
    ['a nested array', [{ a: [1] }]],
    ['different keys', [{ a: 1 }, { b: 1 }]],
    ['an extra key', [{ a: 1 }, { a: 1, b: 2 }]],
    ['a missing key', [{ a: 1, b: 2 }, { a: 1 }]],
  ])('refuses %s', (_, data) => {
    expectBadRequest(() => recordsToTable(data));
  });
});

describe('tableToXml (CSV → XML)', () => {
  it('builds rows → row → field name="…"', () => {
    expect(tableToXml(table)).toEqual({
      rows: {
        row: [
          {
            field: [
              { '@name': 'code', '#text': '001' },
              { '@name': 'name', '#text': 'Anna' },
            ],
          },
          {
            field: [
              { '@name': 'code', '#text': '002' },
              { '@name': 'name', '#text': '' },
            ],
          },
        ],
      },
    });
  });

  it('gives an empty <rows/> for a header-only table', () => {
    expect(tableToXml({ columns: ['a'], rows: [] })).toEqual({ rows: '' });
  });
});

describe('xmlToTable (XML → CSV)', () => {
  it('reads several rows and fields', () => {
    expect(
      xmlToTable({
        rows: {
          row: [
            {
              field: [
                { '@name': 'a', '#text': '1' },
                { '@name': 'b', '#text': '2' },
              ],
            },
            {
              field: [
                { '#text': '4', '@name': 'b' },
                { '@name': 'a', '#text': '3' },
              ],
            },
          ],
        },
      }),
    ).toEqual({
      columns: ['a', 'b'],
      rows: [
        { a: '1', b: '2' },
        { a: '3', b: '4' },
      ],
    });
  });

  it('normalizes a single row and a single field, and an empty field', () => {
    expect(xmlToTable({ rows: { row: { field: { '@name': 'a' } } } })).toEqual({
      columns: ['a'],
      rows: [{ a: '' }],
    });
  });

  it.each<[string, JsonValue]>([
    ['another root', { table: { row: { field: { '@name': 'a' } } } }],
    ['an empty <rows/>', { rows: '' }],
    ['text in <rows>', { rows: 'x' }],
    ['an attribute on <rows>', { rows: { '@id': '1', row: { field: '' } } }],
    ['another child of <rows>', { rows: { row: [], item: '' } }],
    ['an empty <row/>', { rows: { row: '' } }],
    ['another child of <row>', { rows: { row: { cell: 'x' } } }],
    ['a field without a name', { rows: { row: { field: 'x' } } }],
    [
      'a field with another attribute',
      { rows: { row: { field: { '@name': 'a', '@type': 'n' } } } },
    ],
    [
      'a field with a child element',
      { rows: { row: { field: { '@name': 'a', b: 'x' } } } },
    ],
    [
      'a repeated field name',
      {
        rows: {
          row: { field: [{ '@name': 'a' }, { '@name': 'a' }] },
        },
      },
    ],
    [
      'rows with different fields',
      {
        rows: {
          row: [{ field: { '@name': 'a' } }, { field: { '@name': 'b' } }],
        },
      },
    ],
  ])('refuses %s', (_, data) => {
    expectBadRequest(() => xmlToTable(data));
  });
});

describe('toXmlDocument (JSON/YAML → XML root, Note 3)', () => {
  it('keeps an object that already has one root element', () => {
    const data = { catalog: { '@id': '1', book: [{ title: 'A' }] } };
    expect(toXmlDocument(data)).toBe(data);
  });

  it('puts an array into <root> with one <item> per element', () => {
    expect(toXmlDocument([1, { a: 'x' }])).toEqual({
      root: { item: [1, { a: 'x' }] },
    });
  });

  it.each<[string, JsonValue]>([
    ['an object with several keys', { a: 1, b: 2 }],
    ['a single key holding an array', { a: [1, 2] }],
    ['a single attribute key', { '@a': '1' }],
    ['a single #text key', { '#text': 'x' }],
    ['an empty object', {}],
    ['a scalar', 'text'],
    ['null', null],
  ])('wraps %s into <root>', (_, data) => {
    expect(toXmlDocument(data)).toEqual({ root: data });
  });
});

describe('round trips through the real readers and writers', () => {
  const csv = 'code,note\r\n001,"a, ""b""\nc"\r\n002,\r\n';

  it('CSV → XML → CSV gives the same file', async () => {
    const xml = writeXml(tableToXml(await readCsv(file(csv))));
    const table = xmlToTable(await readXml(file(xml)));
    expect(await readText(writeCsv(table))).toBe(csv);
  });

  it('CSV → JSON → CSV and CSV → YAML → CSV give the same file', async () => {
    const records = tableToRecords(await readCsv(file(csv)));
    const fromJson = await readJson(file(writeJson(records)));
    const fromYaml = await readYaml(file(writeYaml(records)));
    expect(await readText(writeCsv(recordsToTable(fromJson)))).toBe(csv);
    expect(await readText(writeCsv(recordsToTable(fromYaml)))).toBe(csv);
  });

  it('JSON → YAML → JSON keeps the data types', async () => {
    const json = '{"a":1,"b":true,"c":null,"d":"001","e":[1.5,{"f":"x"}]}';
    const data = await readJson(file(json));
    expect(await readYaml(file(writeYaml(data)))).toEqual(JSON.parse(json));
  });

  it('XML → JSON → XML gives the same document', async () => {
    const xml =
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<catalog id="7">\n  <book>A</book>\n  <book>B</book>\n</catalog>\n';
    const json = writeJson(await readXml(file(xml)));
    expect(writeXml(toXmlDocument(await readJson(file(json))))).toBe(xml);
  });

  it('JSON array → XML uses <root> and <item>', async () => {
    const data = await readJson(file('[{"a":"1"},{"a":"2"}]'));
    expect(writeXml(toXmlDocument(data))).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<root>\n  <item>\n    <a>1</a>\n  </item>\n' +
        '  <item>\n    <a>2</a>\n  </item>\n</root>\n',
    );
  });
});
