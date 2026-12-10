import { TransformerErrorCode } from '../transformer.types';
import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import {
  checkTableSize,
  checkTreeSize,
  rangeErrorToFormatError,
} from './text-size';

/** The lower bound of `data`: the smallest limit it still passes. */
function treeBound(data: JsonValue): number {
  let max = 0;
  for (;;) {
    try {
      checkTreeSize(max, data);
      return max;
    } catch {
      max += 1;
    }
  }
}

function expectTooLarge(run: () => unknown): void {
  let error: unknown;
  try {
    run();
  } catch (e) {
    error = e;
  }
  expect(error).toBeInstanceOf(TextFormatError);
  expect((error as TextFormatError).code).toBe(
    TransformerErrorCode.PAYLOAD_TOO_LARGE,
  );
}

describe('checkTreeSize', () => {
  it('returns the data when the lower bound fits', () => {
    const data = { a: 'xyz' };
    expect(checkTreeSize(4, data)).toBe(data);
  });

  it.each<[string, JsonValue, number]>([
    ['a string: its length', 'abc', 3],
    ['a number, boolean or null: 1 each', [12345, true, null], 3],
    ['empty containers: 0', [[], {}], 0],
    ['a key and its value', { ab: 'cd' }, 4],
    ['a key per appearance', [{ ab: '' }, { ab: '' }], 4],
    ['a key of an empty array: 0 (XML writes nothing)', { ab: [] }, 0],
    ['#text: 0, @name without @', { '@id': '7', '#text': 'x' }, 4],
  ])('counts %s', (_, data, bound) => {
    expect(treeBound(data)).toBe(bound);
  });

  it('counts a shared (aliased) value once per place it appears', () => {
    const shared = 'x'.repeat(10);
    expect(treeBound([shared, shared, shared])).toBe(30);
  });

  it('throws payload_too_large past the limit', () => {
    expectTooLarge(() => checkTreeSize(2, 'abc'));
  });

  it('stops early on a huge expanded size', () => {
    const shared = 'x'.repeat(1024 * 1024);
    // 10^6 appearances of 1 MiB: ~1 TB if fully counted.
    const huge = Array<string>(1_000_000).fill(shared);
    const started = Date.now();
    expectTooLarge(() => checkTreeSize(50 * 1024 * 1024, huge));
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('handles deep nesting without a stack overflow', () => {
    let deep: JsonValue = 'x';
    for (let i = 0; i < 100_000; i++) {
      deep = [deep];
    }
    expect(checkTreeSize(1, deep)).toBe(deep);
  });
});

describe('checkTableSize', () => {
  const table = {
    columns: ['ab', 'c'],
    rows: [
      { ab: 'x', c: 'yz' },
      { ab: '', c: 'w' },
    ],
  };

  it('counts the header once and every value', () => {
    // "ab" + "c" + "x" + "yz" + "" + "w" = 7
    expect(checkTableSize(7, table)).toBe(table);
    expectTooLarge(() => checkTableSize(6, table));
  });

  it('checks a header-only table', () => {
    expectTooLarge(() => checkTableSize(2, { columns: ['abc'], rows: [] }));
  });
});

describe('rangeErrorToFormatError', () => {
  it('maps a string too long for V8 to payload_too_large', () => {
    const error = rangeErrorToFormatError(
      new RangeError('Invalid string length'),
    );
    expect(error.code).toBe(TransformerErrorCode.PAYLOAD_TOO_LARGE);
  });

  it('maps a stack overflow to bad_request', () => {
    const error = rangeErrorToFormatError(
      new RangeError('Maximum call stack size exceeded'),
    );
    expect(error.code).toBe(TransformerErrorCode.BAD_REQUEST);
  });
});
