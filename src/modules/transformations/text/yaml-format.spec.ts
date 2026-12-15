import { Readable } from 'node:stream';

import { TransformerErrorCode } from '../transformer.types';
import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import { readYaml, writeYaml } from './yaml-format';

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

describe('readYaml', () => {
  it('reads maps, sequences and every core type', async () => {
    const yaml = `# a comment
name: Zürich
count: 3
ratio: -1.5
hex: 0x1F
ok: true
nothing: null
tilde: ~
quoted: "001"
plain: 001
list: [a, 1, false]
nested:
  - k: v
`;
    await expect(readYaml(file(yaml))).resolves.toEqual({
      name: 'Zürich',
      count: 3,
      ratio: -1.5,
      hex: 31,
      ok: true,
      nothing: null,
      tilde: null,
      quoted: '001',
      plain: 1,
      list: ['a', 1, false],
      nested: [{ k: 'v' }],
    });
  });

  it('uses YAML 1.2: yes/no and dates stay strings, << is a plain key', async () => {
    await expect(
      readYaml(file('a: yes\nd: 2001-12-14\n<<: {x: 1}')),
    ).resolves.toEqual({ a: 'yes', d: '2001-12-14', '<<': { x: 1 } });
  });

  it('allows core tags and expands aliases', async () => {
    await expect(
      readYaml(file('a: !!str 1\nb: !!int "2"\nc: &x [1]\nd: *x')),
    ).resolves.toEqual({ a: '1', b: 2, c: [1], d: [1] });
  });

  it.each([
    ['a string', 'hi', 'hi'],
    ['null', '~', null],
    ['a JSON document', '{"a": [1, "x"]}', { a: [1, 'x'] }],
    ['one document with markers', '---\na: 1\n...\n', { a: 1 }],
  ])('reads %s as the root value', async (_case, text, expected) => {
    await expect(readYaml(file(text))).resolves.toEqual(expected);
  });

  it('drops a leading BOM and handles chunks', async () => {
    await expect(
      readYaml(file([0xef, 0xbb, 0xbf], 'имя: Zü', 'rich')),
    ).resolves.toEqual({ имя: 'Zürich' });
  });

  it('keeps a __proto__ key as plain data', async () => {
    const data = (await readYaml(file('__proto__: {x: 1}'))) as object;
    expect(Object.hasOwn(data, '__proto__')).toBe(true);
    expect(Object.getPrototypeOf(data)).toBe(Object.prototype);
  });

  describe('safe loading', () => {
    it.each([
      ['a JS function tag', 'f: !!js/function "function () { return 1 }"'],
      ['a JS undefined tag', 'a: !<tag:yaml.org,2002:js/undefined> x'],
      ['a Python object tag', '!!python/object/apply:os.system ["id"]'],
      ['a custom local tag', 'x: !custom 1'],
      ['a binary tag (would make a Buffer)', 'b: !!binary aGk='],
      ['a set tag (would make a Set)', 's: !!set {a}'],
      ['a timestamp tag (would make a Date)', 'd: !!timestamp 2001-12-14'],
      ['an ordered map tag', 'o: !!omap [a: 1]'],
      ['a tag that does not fit the value', 'a: !!int x'],
    ])('rejects %s', async (_case, yaml) => {
      await expectBadRequest(readYaml(file(yaml)));
    });

    it('rejects an alias bomb ("billion laughs")', async () => {
      const yaml = [
        'a: &a [x, x, x, x, x, x, x, x, x]',
        'b: &b [*a, *a, *a, *a, *a, *a, *a, *a, *a]',
        'c: &c [*b, *b, *b, *b, *b, *b, *b, *b, *b]',
        'd: &d [*c, *c, *c, *c, *c, *c, *c, *c, *c]',
        'e: [*d, *d, *d, *d, *d, *d, *d, *d, *d]',
      ].join('\n');
      await expectBadRequest(readYaml(file(yaml)));
    });
  });

  it.each([
    ['an empty file', ''],
    ['a comment-only file', '# nothing\n'],
    ['a syntax error', 'a: [1, 2'],
    ['a tab as indentation', 'a:\n\tb: 1'],
    ['several documents', '---\na: 1\n---\nb: 2'],
    ['a duplicate key', 'a: 1\na: 2'],
    ['a duplicate key in flow style', '{"a": 1, "a": 2}'],
    ['keys that become the same JS key', '1: a\n"1": b'],
    ['null and "" keys', 'null: a\n"": b'],
    ['a sequence as a key', '? [a, b]\n: c'],
    ['a map as a key', '? {a: 1}\n: c'],
    ['an unknown alias', 'a: *x'],
    ['.inf', 'a: .inf'],
    ['-.inf', 'a: [-.inf]'],
    ['.nan', 'a: .nan'],
  ])('rejects %s', async (_case, yaml) => {
    await expectBadRequest(readYaml(file(yaml)));
  });

  it('rejects invalid UTF-8', async () => {
    await expectBadRequest(readYaml(file('a: ', [0xc3, 0x28])));
  });

  it('never puts the file contents into the error message', async () => {
    const error = await expectBadRequest(readYaml(file('secret: [nope')));
    expect(error.message).not.toContain('secret');
  });
});

describe('writeYaml', () => {
  it('writes YAML indented with 2 spaces', () => {
    expect(writeYaml({ a: [1, 'x'], b: { c: null } })).toBe(
      'a:\n  - 1\n  - x\nb:\n  c: null\n',
    );
  });

  it('quotes strings that would read back as another type', () => {
    expect(writeYaml(['001', 'true', 'null', '1.5', '', 'a: b'])).toBe(
      '- "001"\n- "true"\n- "null"\n- "1.5"\n- ""\n- "a: b"\n',
    );
  });

  it('writes a value used twice as a copy, not an alias', () => {
    const shared = { x: 1 };
    expect(writeYaml({ a: shared, b: shared })).toBe(
      'a:\n  x: 1\nb:\n  x: 1\n',
    );
  });

  it('round-trips through readYaml keeping types', async () => {
    const data: JsonValue = {
      text: 'a "quote"\n\\ é 😀 # not a comment',
      long: 'x'.repeat(200),
      list: [0, -1.5, 1e21, false, null, {}, [], '001', 'true'],
      nested: { deep: { key: 'v' } },
      '': 'empty key',
    };
    await expect(readYaml(file(writeYaml(data)))).resolves.toEqual(data);
  });

  it.each<[string, unknown]>([
    ['Infinity', [Infinity]],
    ['NaN', { a: NaN }],
    ['undefined', { a: undefined }],
    ['a bigint', [1n]],
    ['a Date', { at: new Date(0) }],
    ['a Map', new Map()],
    ['a Buffer', { b: Buffer.from('hi') }],
    ['a function', () => 1],
  ])('rejects %s instead of changing it', (_case, data) => {
    expect(() => writeYaml(data as JsonValue)).toThrow(TextFormatError);
  });
});
