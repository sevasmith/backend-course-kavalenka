import { Readable } from 'node:stream';

import { TransformerErrorCode } from '../transformer.types';
import { TextFormatError } from './text-format-error';
import { decodeUtf8, encodeUtf8, readUtf8Text } from './utf8-text';

/** A stream that emits exactly these chunks, like a file read in parts. */
const chunks = (...parts: number[][]): Readable =>
  Readable.from(parts.map((bytes) => Buffer.from(bytes)));

const bytes = (text: string): number[] => [...Buffer.from(text, 'utf8')];

const BOM_BYTES = [0xef, 0xbb, 0xbf];

async function expectBadRequest(promise: Promise<unknown>): Promise<void> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(TextFormatError);
  expect((error as TextFormatError).code).toBe(
    TransformerErrorCode.BAD_REQUEST,
  );
}

describe('readUtf8Text', () => {
  it('reads plain UTF-8, including non-Latin text and emoji', async () => {
    await expect(readUtf8Text(chunks(bytes('имя,città,😀')))).resolves.toBe(
      'имя,città,😀',
    );
  });

  it('removes a BOM at the very start', async () => {
    await expect(
      readUtf8Text(chunks([...BOM_BYTES, ...bytes('a,b')])),
    ).resolves.toBe('a,b');
  });

  it('removes a BOM split across the first chunks', async () => {
    await expect(
      readUtf8Text(chunks([0xef], [0xbb, 0xbf, ...bytes('a')])),
    ).resolves.toBe('a');
  });

  it('rejects a BOM anywhere but the start', async () => {
    await expectBadRequest(
      readUtf8Text(chunks([...bytes('a'), ...BOM_BYTES, ...bytes('b')])),
    );
  });

  it('rejects a second BOM right after the first', async () => {
    await expectBadRequest(
      readUtf8Text(chunks([...BOM_BYTES, ...BOM_BYTES, ...bytes('a')])),
    );
  });

  it('rejects a BOM at the start of a later chunk', async () => {
    await expectBadRequest(readUtf8Text(chunks(bytes('a'), BOM_BYTES)));
  });

  it('joins a character split between two chunks', async () => {
    const [first, second] = bytes('é'); // 0xc3 0xa9
    await expect(
      readUtf8Text(chunks([...bytes('caf'), first], [second])),
    ).resolves.toBe('café');
  });

  it('rejects invalid bytes', async () => {
    await expectBadRequest(readUtf8Text(chunks([0xc3, 0x28])));
  });

  it('rejects a file that ends in the middle of a character', async () => {
    await expectBadRequest(readUtf8Text(chunks([...bytes('a'), 0xe2, 0x82])));
  });

  it('rejects overlong encodings and UTF-16 surrogates in UTF-8', async () => {
    await expectBadRequest(readUtf8Text(chunks([0xc0, 0xaf]))); // overlong "/"
    await expectBadRequest(readUtf8Text(chunks([0xed, 0xa0, 0x80]))); // U+D800
  });

  it('never puts the file contents into the error message', async () => {
    const error = (await readUtf8Text(chunks([...bytes('secret'), 0xff])).catch(
      (e: unknown) => e,
    )) as Error;
    expect(error.message).not.toContain('secret');
  });

  it('reads an empty input as an empty string', async () => {
    await expect(readUtf8Text(chunks())).resolves.toBe('');
  });
});

describe('decodeUtf8', () => {
  it('yields text chunk by chunk without waiting for the whole file', async () => {
    const parts: string[] = [];
    for await (const part of decodeUtf8(
      chunks(bytes('a,b\n'), bytes('1,2\n')),
    )) {
      parts.push(part);
    }
    expect(parts).toEqual(['a,b\n', '1,2\n']);
  });
});

describe('encodeUtf8', () => {
  it('writes UTF-8 without a BOM', () => {
    const out = encodeUtf8('é😀');
    expect([...out]).toEqual(bytes('é😀'));
    expect([...out.subarray(0, 3)]).not.toEqual(BOM_BYTES);
  });

  it('rejects a lone surrogate instead of turning it into U+FFFD', () => {
    expect(() => encodeUtf8('a\ud800b')).toThrow(TextFormatError);
    expect(() => encodeUtf8('\udc00')).toThrow(TextFormatError);
  });
});
