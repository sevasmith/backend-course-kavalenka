import { containsRepeatedKey } from '../../../core/http/json-repeated-key';
import { TextFormatError } from './text-format-error';
import { rangeErrorToFormatError } from './text-size';
import { readUtf8Text } from './utf8-text';

/**
 * JSON reader and writer (2.1 "JSON and YAML", plan task 5).
 *
 * JSON follows RFC 8259. The built-in `JSON.parse` already is strict:
 * no `NaN`, no `Infinity`, no comments, no trailing commas and nothing but
 * whitespace after the root value. Two gaps remain, closed here:
 * - duplicate keys: `JSON.parse` silently keeps the last value, so the raw
 *   text is checked with `containsRepeatedKey` (the same check as the
 *   strict request bodies, theory 1.5);
 * - a number too big for a double (`1e400`) becomes `Infinity`, which JSON
 *   can't hold and YAML would write as `.inf`, so it is rejected too.
 *
 * Both functions are shape-agnostic: any JSON value goes. Which shapes a
 * target accepts (e.g. only an array of flat objects for CSV) is task 7.
 *
 * Imports stay relative and side-effect free: this runs in a worker process.
 */

/** Any value JSON can hold. */
export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

/**
 * Reads a whole JSON file (Note 1: no streaming, the input limit protects
 * memory).
 *
 * Errors: invalid UTF-8, an empty file, invalid syntax (incl. `NaN`,
 * `Infinity`, data after the root), a duplicate key or a number out of
 * range → `TextFormatError` (`bad_request`). The `SyntaxError` message is
 * dropped: it quotes the file.
 */
export async function readJson(
  input: AsyncIterable<Uint8Array>,
): Promise<JsonValue> {
  const text = await readUtf8Text(input);

  let data: JsonValue;
  try {
    data = JSON.parse(text) as JsonValue;
  } catch {
    // Also covers an empty or whitespace-only file.
    throw new TextFormatError('The JSON file is invalid');
  }

  // Only meaningful on valid JSON, so it runs after `JSON.parse` succeeds.
  if (containsRepeatedKey(text)) {
    throw new TextFormatError('The JSON file has a duplicate key');
  }
  if (hasNonFiniteNumber(data)) {
    throw new TextFormatError('The JSON file has a number out of range');
  }
  return data;
}

/**
 * Writes data as JSON text, indented with 2 spaces.
 *
 * The data comes from another reader (CSV, XML, YAML) through the shape
 * rules. `JSON.stringify` would silently change some values instead of
 * failing: `Infinity` → `null`, `undefined` dropped, a `Date` → a string.
 * So anything that is not a plain JSON value is a `TextFormatError` here,
 * never a quietly different result.
 */
export function writeJson(data: JsonValue): string {
  let text: string | undefined;
  try {
    text = JSON.stringify(data, checkJsonValue, 2);
  } catch (error) {
    if (error instanceof TextFormatError) {
      throw error;
    }
    // Nested too deep (a stack overflow → 400) or a result too long
    // for one string (→ 413).
    if (error instanceof RangeError) {
      throw rangeErrorToFormatError(error);
    }
    throw error;
  }
  if (text === undefined) {
    throw new TextFormatError('The data is not a JSON value');
  }
  return text;
}

/**
 * Writes a JSON array item by item: together the pieces are exactly what
 * `writeJson` returns for the whole array, but only one item is in memory
 * at a time.
 *
 * `maxBytes` is the result limit. An object can be much longer than its CSV
 * row (it repeats every column name), so past the limit no more items are
 * written. The rest is still read to its end: a broken record there is a
 * 400, which wins over the 413 (the caller counts the bytes and reports it).
 */
export async function* writeJsonArray(
  items: AsyncIterable<JsonValue>,
  maxBytes: number,
): AsyncGenerator<string> {
  let isEmpty = true;
  // UTF-16 units, never more than the UTF-8 bytes (`text-size.ts`).
  let length = 0;
  for await (const item of items) {
    if (length > maxBytes) {
      continue;
    }
    // `[\n  item\n]` without the brackets: the item, already indented.
    const text = writeJson([item]).slice(1, -2);
    const piece = (isEmpty ? '[' : ',') + text;
    isEmpty = false;
    length += piece.length;
    yield piece;
  }
  yield isEmpty ? '[]' : '\n]';
}

/**
 * `JSON.stringify` replacer: passes JSON values through, throws on the
 * rest. It reads the original value from `holder`, because `value` has
 * already been through `toJSON` (a `Date` would arrive as a string).
 */
function checkJsonValue(
  this: Record<string, unknown>,
  key: string,
  value: unknown,
): unknown {
  const original = this[key];
  if (!isJsonValue(original)) {
    throw new TextFormatError('The data is not a JSON value');
  }
  return value;
}

/**
 * Whether a value is a JSON value at its top level: `null`, a boolean, a
 * string, a finite number, an array or a plain object. One level only: the
 * caller checks the children (`JSON.stringify` calls the replacer for each;
 * the YAML writer walks them).
 */
export function isJsonValue(value: unknown): boolean {
  if (value === null) {
    return true;
  }
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return true;
    case 'number':
      return Number.isFinite(value);
    case 'object': {
      if (Array.isArray(value)) {
        return true;
      }
      const prototype: unknown = Object.getPrototypeOf(value);
      return prototype === Object.prototype || prototype === null;
    }
    default:
      // undefined, bigint, symbol, function.
      return false;
  }
}

/**
 * Whether parsed JSON holds `Infinity` / `-Infinity` (a number literal out
 * of the double range). Iterative, so a deeply nested file can't overflow
 * the stack.
 */
function hasNonFiniteNumber(data: JsonValue): boolean {
  const pending: JsonValue[] = [data];
  while (pending.length > 0) {
    const value = pending.pop() as JsonValue;
    if (typeof value === 'number' && !Number.isFinite(value)) {
      return true;
    }
    if (typeof value === 'object' && value !== null) {
      // A loop, not `push(...items)`: a huge array would exceed the
      // argument limit.
      for (const item of Array.isArray(value) ? value : Object.values(value)) {
        pending.push(item);
      }
    }
  }
  return false;
}
