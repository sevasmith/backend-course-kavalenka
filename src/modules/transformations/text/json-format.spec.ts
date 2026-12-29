import { Readable } from 'node:stream';
import { text as readText } from 'node:stream/consumers';

import { TransformerErrorCode } from '../transformer.types';
import {
  readJson,
  writeJson,
  writeJsonArray,
  type JsonValue,
} from './json-format';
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

describe('readJson', () => {
  it('reads objects, arrays and every JSON type', async () => {
    await expect(
      readJson(file('{"a":[1,-2.5e3,"x",true,false,null],"b":{}}')),
    ).resolves.toEqual({ a: [1, -2500, 'x', true, false, null], b: {} });
  });

  it.each([
    ['a string', '"hi"', 'hi'],
    ['a number', '42', 42],
    ['null', 'null', null],
    ['an empty array', ' [ ] \n', []],
  ])('reads %s as the root value', async (_case, text, expected) => {
    await expect(readJson(file(text))).resolves.toEqual(expected);
  });

  it('reads Unicode, escapes and drops a leading BOM', async () => {
    await expect(
      readJson(file([0xef, 0xbb, 0xbf], '{"имя":"Zürich \\u00e9 😀"}')),
    ).resolves.toEqual({ имя: 'Zürich é 😀' });
  });

  it('reads a file split across chunks', async () => {
    await expect(readJson(file('{"a":"x', 'y"}'))).resolves.toEqual({
      a: 'xy',
    });
  });

  it('allows the same key in different objects', async () => {
    await expect(readJson(file('[{"a":1},{"a":2}]'))).resolves.toEqual([
      { a: 1 },
      { a: 2 },
    ]);
  });

  it('keeps a __proto__ key as plain data', async () => {
    const data = (await readJson(file('{"__proto__":{"x":1}}'))) as object;
    expect(Object.hasOwn(data, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
  });

  it.each([
    ['an empty file', ''],
    ['a whitespace-only file', ' \n'],
    ['NaN', '{"a":NaN}'],
    ['Infinity', '[Infinity]'],
    ['-Infinity', '[-Infinity]'],
    ['a number out of range', '[1e400]'],
    ['data after the root value', '{"a":1}{"b":2}'],
    ['a second root value', '1 2'],
    ['a duplicate key', '{"a":1,"a":2}'],
    ['a duplicate key written with an escape', '{"a":1,"\\u0061":2}'],
    ['a nested duplicate key', '[{"x":{"k":1,"k":1}}]'],
    ['single quotes', "{'a':1}"],
    ['a trailing comma', '[1,2,]'],
    ['a comment', '{"a":1} // note'],
    ['an unquoted key', '{a:1}'],
    ['a leading zero', '[01]'],
    ['an unclosed object', '{"a":1'],
  ])('rejects %s', async (_case, text) => {
    await expectBadRequest(readJson(file(text)));
  });

  it('rejects invalid UTF-8', async () => {
    await expectBadRequest(readJson(file('{"a":"', [0xc3, 0x28], '"}')));
  });

  it('never puts the file contents into the error message', async () => {
    const error = await expectBadRequest(readJson(file('{"secret": nope}')));
    expect(error.message).not.toContain('secret');
  });
});

describe('writeJson', () => {
  it('writes JSON indented with 2 spaces', () => {
    expect(writeJson({ a: [1, 'x'], b: null })).toBe(
      '{\n  "a": [\n    1,\n    "x"\n  ],\n  "b": null\n}',
    );
  });

  it('keeps types, Unicode and strings like "001"', () => {
    expect(writeJson(['001', 1, true, 'é😀'])).toBe(
      '[\n  "001",\n  1,\n  true,\n  "é😀"\n]',
    );
  });

  it('round-trips through readJson without losing anything', async () => {
    const data: JsonValue = {
      text: 'a "quote"\n\\ é',
      list: [0, -1.5, 1e21, false, null, {}, []],
      nested: { deep: { key: 'v' } },
    };
    await expect(readJson(file(writeJson(data)))).resolves.toEqual(data);
  });

  it.each<[string, unknown]>([
    ['Infinity', [Infinity]],
    ['NaN', { a: NaN }],
    ['undefined', { a: undefined }],
    ['a bigint', [1n]],
    ['a Date', { at: new Date(0) }],
    ['a Map', new Map()],
    ['a function', () => 1],
  ])('rejects %s instead of changing it', (_case, data) => {
    expect(() => writeJson(data as JsonValue)).toThrow(TextFormatError);
  });
});

describe('writeJsonArray', () => {
  const write = (items: JsonValue[], maxBytes = Infinity) =>
    readText(writeJsonArray(Readable.from(items), maxBytes));

  it.each<[string, JsonValue[]]>([
    ['no items', []],
    ['one item', [{ a: '1' }]],
    [
      'several items',
      [
        { a: '1', b: '' },
        { a: 'é😀', b: '"\n\u0000' },
      ],
    ],
    ['keys JS reorders', [{ b: 'x', 2: 'y', 1: 'z' }]],
    ['a lone surrogate', [{ a: '\ud800' }]],
    ['nested and empty items', [{ a: [1, { b: [] }] }, {}, [], 'x', 1, true]],
  ])('writes the same text as writeJson: %s', async (_, items) => {
    expect(await write(items)).toBe(writeJson(items));
  });

  it('writes no more items past the limit, but reads them all', async () => {
    let read = 0;
    const items = (async function* () {
      for (; read < 1000; read += 1) {
        yield await Promise.resolve({ a: 'x'.repeat(100) });
      }
    })();
    const text = await readText(writeJsonArray(items, 1000));

    expect(read).toBe(1000);
    expect(text.length).toBeGreaterThan(1000);
    expect(text.length).toBeLessThan(1300);
  });

  it('rejects an item that is not a JSON value', async () => {
    await expectBadRequest(write([{ a: '1' }, { a: Infinity }]));
  });
});
