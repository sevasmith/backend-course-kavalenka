import { Readable } from 'node:stream';

import { TransformerErrorCode } from '../transformer.types';
import { readCsv, writeCsv, type CsvTable } from './csv-format';
import { TextFormatError } from './text-format-error';

/** The file as a byte stream, optionally cut into several chunks. */
const file = (...parts: (string | number[])[]): Readable =>
  Readable.from(
    parts.map((part) =>
      typeof part === 'string' ? Buffer.from(part, 'utf8') : Buffer.from(part),
    ),
  );

async function expectBadRequest(promise: Promise<unknown>): Promise<Error> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TextFormatError);
  expect((error as TextFormatError).code).toBe(
    TransformerErrorCode.BAD_REQUEST,
  );
  return error as Error;
}

describe('readCsv', () => {
  it('reads the header and the records as strings', async () => {
    await expect(readCsv(file('name,age\nAnna,30\n'))).resolves.toEqual({
      columns: ['name', 'age'],
      rows: [{ name: 'Anna', age: '30' }],
    });
  });

  it('keeps 001, true and empty values as strings', async () => {
    const { rows } = await readCsv(file('code,flag,note\n001,true,\n'));
    expect(rows).toEqual([{ code: '001', flag: 'true', note: '' }]);
  });

  it('reads quotes, commas and line breaks inside fields', async () => {
    const { rows } = await readCsv(
      file('name,note\n"Smith, Anna","She said ""hi""\nand left"\n'),
    );
    expect(rows).toEqual([
      { name: 'Smith, Anna', note: 'She said "hi"\nand left' },
    ]);
  });

  it('keeps spaces, accepts CRLF and a missing last line break', async () => {
    const { rows } = await readCsv(file('a,b\r\n 1 ,2\r\n3,4'));
    expect(rows).toEqual([
      { a: ' 1 ', b: '2' },
      { a: '3', b: '4' },
    ]);
  });

  it('reads a header-only file as a table without rows', async () => {
    await expect(readCsv(file('a,b\n'))).resolves.toEqual({
      columns: ['a', 'b'],
      rows: [],
    });
  });

  it('reads Unicode and drops a leading BOM', async () => {
    const { columns, rows } = await readCsv(
      file([0xef, 0xbb, 0xbf], 'имя,city\nАнна,Zürich\n'),
    );
    expect(columns).toEqual(['имя', 'city']);
    expect(rows).toEqual([{ имя: 'Анна', city: 'Zürich' }]);
  });

  it('reads a record split across chunks', async () => {
    const { rows } = await readCsv(file('a,b\n"x,', 'y",2\n'));
    expect(rows).toEqual([{ a: 'x,y', b: '2' }]);
  });

  it('keeps a __proto__ column as plain data', async () => {
    const { rows } = await readCsv(file('__proto__,b\n1,2\n'));
    expect(Object.hasOwn(rows[0], '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
  });

  it.each([
    ['an empty file', ''],
    ['a duplicate column name', 'a,a\n1,2\n'],
    ['an empty column name', 'a,\n1,2\n'],
    ['a record with too few fields', 'a,b\n1\n'],
    ['a record with too many fields', 'a,b\n1,2,3\n'],
    ['an empty line between records', 'a,b\n1,2\n\n3,4\n'],
    ['an unclosed quote', 'a,b\n"x,2\n'],
    ['a quote inside an unquoted field', 'a,b\nx"y,2\n'],
  ])('rejects %s', async (_case, text) => {
    await expectBadRequest(readCsv(file(text)));
  });

  it('rejects invalid UTF-8', async () => {
    await expectBadRequest(readCsv(file('a,b\n', [0xc3, 0x28], ',1\n')));
  });

  it('never puts the file contents into the error message', async () => {
    const error = await expectBadRequest(readCsv(file('a,b\nsecret-value\n')));
    expect(error.message).not.toContain('secret');
  });

  it('reads one-column files where an empty line is an empty value', async () => {
    const { rows } = await readCsv(file('x\nA\n\nB\n'));
    expect(rows).toEqual([{ x: 'A' }, { x: '' }, { x: 'B' }]);
  });
});

describe('writeCsv', () => {
  it('writes the header and the rows with CRLF', () => {
    expect(
      writeCsv({
        columns: ['name', 'age'],
        rows: [{ name: 'Anna', age: '30' }],
      }),
    ).toBe('name,age\r\nAnna,30\r\n');
  });

  it('quotes fields with commas, quotes and line breaks', () => {
    expect(
      writeCsv({
        columns: ['a', 'b'],
        rows: [{ a: 'x, y', b: 'say "hi"\nbye' }],
      }),
    ).toBe('a,b\r\n"x, y","say ""hi""\nbye"\r\n');
  });

  it('writes a header-only table', () => {
    expect(writeCsv({ columns: ['a', 'b'], rows: [] })).toBe('a,b\r\n');
  });

  it('round-trips through readCsv without losing anything', async () => {
    const table: CsvTable = {
      columns: ['code', 'text'],
      rows: [
        { code: '001', text: 'a, "b"\r\nc' },
        { code: '', text: ' 😀 ' },
      ],
    };
    await expect(readCsv(file(writeCsv(table)))).resolves.toEqual(table);
  });

  it.each<[string, CsvTable]>([
    ['no columns', { columns: [], rows: [] }],
    ['an empty column name', { columns: [''], rows: [] }],
    ['duplicate columns', { columns: ['a', 'a'], rows: [] }],
    ['a row with a missing key', { columns: ['a', 'b'], rows: [{ a: '1' }] }],
    ['a row with an extra key', { columns: ['a'], rows: [{ a: '1', b: '2' }] }],
    [
      'a value that is not a string',
      {
        columns: ['a'],
        rows: [{ a: 1 as unknown as string }],
      },
    ],
  ])('rejects %s', (_case, table) => {
    expect(() => writeCsv(table)).toThrow(TextFormatError);
  });
});
