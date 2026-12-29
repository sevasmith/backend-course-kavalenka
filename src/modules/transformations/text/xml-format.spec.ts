import { Readable } from 'node:stream';

import { TransformerErrorCode } from '../transformer.types';
import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import { readXml, writeXml } from './xml-format';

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

describe('readXml', () => {
  it('uses @attribute, #text and arrays for repeated elements', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<!-- a comment -->
<rows>
  <row id="1">
    <field name="a">001</field>
    <field name="b"/>
  </row>
  <row id="2"><field name="a">x</field></row>
  <note lang="en">hi</note>
</rows>`;
    await expect(readXml(file(xml))).resolves.toEqual({
      rows: {
        row: [
          {
            '@id': '1',
            field: [{ '@name': 'a', '#text': '001' }, { '@name': 'b' }],
          },
          { '@id': '2', field: { '@name': 'a', '#text': 'x' } },
        ],
        note: { '@lang': 'en', '#text': 'hi' },
      },
    });
  });

  it('reads a single element as a value, not a one-item array', async () => {
    await expect(readXml(file('<r><i>1</i></r>'))).resolves.toEqual({
      r: { i: '1' },
    });
  });

  it('keeps every value a string and keeps spaces in text', async () => {
    await expect(
      readXml(file('<r><n>1.50</n><b>true</b><s> a </s><e></e></r>')),
    ).resolves.toEqual({ r: { n: '1.50', b: 'true', s: ' a ', e: '' } });
  });

  it('decodes predefined entities, character references and CDATA', async () => {
    await expect(
      readXml(
        file(
          '<r a="&quot;&amp;&apos;">&lt;&gt; &#65;&#x1F600; <![CDATA[&amp;<b>]]></r>',
        ),
      ),
    ).resolves.toEqual({ r: { '@a': `"&'`, '#text': '<> A😀 &amp;<b>' } });
  });

  it('reads Unicode, drops a leading BOM and handles chunks', async () => {
    await expect(
      readXml(file([0xef, 0xbb, 0xbf], '<имя>Zü', 'rich</имя>')),
    ).resolves.toEqual({ имя: 'Zürich' });
  });

  it('keeps namespace prefixes as part of the name', async () => {
    await expect(
      readXml(file('<x:r xmlns:x="urn:x"><x:a>1</x:a></x:r>')),
    ).resolves.toEqual({ 'x:r': { '@xmlns:x': 'urn:x', 'x:a': '1' } });
  });

  describe('anti-XXE', () => {
    it.each([
      [
        'an external entity (file)',
        '<?xml version="1.0"?><!DOCTYPE r [<!ENTITY e SYSTEM "file:///etc/passwd">]><r>&e;</r>',
      ],
      [
        'an external entity (URL)',
        '<!DOCTYPE r [<!ENTITY e SYSTEM "http://127.0.0.1/x">]><r>&e;</r>',
      ],
      [
        'an external parameter entity',
        '<!DOCTYPE r [<!ENTITY % p SYSTEM "http://127.0.0.1/x.dtd"> %p;]><r/>',
      ],
      ['an external DTD', '<!DOCTYPE r SYSTEM "http://127.0.0.1/x.dtd"><r/>'],
      ['an internal entity', '<!DOCTYPE r [<!ENTITY e "hi">]><r>&e;</r>'],
      [
        'a "billion laughs" entity bomb',
        '<!DOCTYPE r [<!ENTITY a "aaaa"><!ENTITY b "&a;&a;&a;&a;">]><r>&b;</r>',
      ],
      ['an empty DOCTYPE', '<!DOCTYPE r><r/>'],
    ])('rejects %s', async (_case, xml) => {
      await expectBadRequest(readXml(file(xml)));
    });

    it('never makes a network request', async () => {
      const fetchSpy = jest.spyOn(globalThis, 'fetch');
      await expectBadRequest(
        readXml(
          file(
            '<!DOCTYPE r [<!ENTITY e SYSTEM "http://127.0.0.1/x">]><r>&e;</r>',
          ),
        ),
      );
      expect(fetchSpy).not.toHaveBeenCalled();
      fetchSpy.mockRestore();
    });
  });

  it.each([
    ['an empty file', ''],
    ['a whitespace-only file', ' \n'],
    ['plain text', 'hello'],
    ['an unclosed element', '<r><a></r>'],
    ['a mismatched closing tag', '<r></a>'],
    ['two root elements', '<a/><b/>'],
    ['a repeated root element', '<a/><a/>'],
    ['text after the root', '<r></r>junk'],
    ['a repeated attribute', '<r a="1" a="2"/>'],
    ['a bare &', '<r>a & b</r>'],
    ['an unknown entity', '<r>&nbsp;</r>'],
    ['an unknown entity in an attribute', '<r a="&foo;"/>'],
    ['a reference to U+0000', '<r>&#0;</r>'],
    ['a reference out of range', '<r>&#x110000;</r>'],
    ['an invalid name', '<1a/>'],
    ['a __proto__ element', '<r><__proto__>1</__proto__></r>'],
  ])('rejects %s', async (_case, xml) => {
    await expectBadRequest(readXml(file(xml)));
  });

  it('rejects invalid UTF-8', async () => {
    await expectBadRequest(readXml(file('<r>', [0xc3, 0x28], '</r>')));
  });

  it('never puts the file contents into the error message', async () => {
    const error = await expectBadRequest(readXml(file('<secret></nope>')));
    expect(error.message).not.toContain('secret');
  });
});

describe('writeXml', () => {
  it('writes the convention back as indented XML', () => {
    expect(
      writeXml({
        rows: {
          row: [
            { '@id': 1, field: { '@name': 'a', '#text': '001' } },
            { '@id': 2, field: '' },
          ],
        },
      }),
    ).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<rows>\n' +
        '  <row id="1">\n' +
        '    <field name="a">001</field>\n' +
        '  </row>\n' +
        '  <row id="2">\n' +
        '    <field/>\n' +
        '  </row>\n' +
        '</rows>\n',
    );
  });

  it('writes numbers and booleans as text and null as an empty element', () => {
    expect(writeXml({ r: { n: 1.5, b: false, z: null, l: [1, null] } })).toBe(
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<r>\n' +
        '  <n>1.5</n>\n' +
        '  <b>false</b>\n' +
        '  <z/>\n' +
        '  <l>1</l>\n' +
        '  <l/>\n' +
        '</r>\n',
    );
  });

  it('escapes markup characters in text and attributes', () => {
    expect(writeXml({ r: { '@a': `"<&>'`, '#text': '<b>&amp;' } })).toContain(
      '<r a="&quot;&lt;&amp;&gt;&apos;">&lt;b&gt;&amp;amp;</r>',
    );
  });

  it('round-trips through readXml', async () => {
    const data: JsonValue = {
      'x:doc': {
        '@xmlns:x': 'urn:x',
        item: [
          { '@id': '1', '#text': ' spaced ' },
          { '@id': '2', name: 'Zürich 😀', tags: { tag: ['a', 'b'] } },
        ],
        text: 'a <b> & "c"\nline',
        empty: '',
      },
    };
    await expect(readXml(file(writeXml(data)))).resolves.toEqual(data);
  });

  it.each<[string, unknown]>([
    ['a string root', 'text'],
    ['an array root', [{ a: 1 }]],
    ['null', null],
    ['two root keys', { a: 1, b: 2 }],
    ['no root key', {}],
    ['a repeated root', { r: [1, 2] }],
    ['an attribute as the root', { '@a': 1 }],
    ['#text as the root', { '#text': 'x' }],
    ['a name with a space', { r: { 'a b': 1 } }],
    ['a name starting with a digit', { r: { '1x': 1 } }],
    ['an empty attribute name', { r: { '@': 1 } }],
    ['an invalid attribute name', { r: { '@a b': 1 } }],
    ['a processing instruction key', { r: { '?pi': 1 } }],
    ['an array inside an array', { r: { a: [[1, 2]] } }],
    ['an object as an attribute', { r: { '@a': { b: 1 } } }],
    ['null as an attribute', { r: { '@a': null } }],
    ['an array as #text', { r: { '#text': ['a'] } }],
    ['U+0000 in text', { r: 'a\u0000b' }],
    ['a lone surrogate', { r: '\ud800' }],
    ['Infinity', { r: Infinity }],
    ['a Date', { r: new Date(0) }],
    ['undefined', { r: { a: undefined } }],
  ])('rejects %s', (_case, data) => {
    expect(() => writeXml(data as JsonValue)).toThrow(TextFormatError);
  });
});
