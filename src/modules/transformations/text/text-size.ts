import { TransformerErrorCode } from '../transformer.types';
import type { CsvTable } from './csv-format';
import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';

/**
 * The result limit for the text formats (2.1: at most 50 MiB → 413),
 * checked **before** the writer runs.
 *
 * Why: most writers build the whole result in memory, and the output stream
 * only sees it afterwards. (CSV → JSON is written record by record and stops
 * at the limit by itself, `writeJsonArray`.) A small input can expand a lot. In a 6 MiB CSV
 * with long column names and empty rows, JSON, YAML and XML repeat every
 * name in every row, so the result is gigabytes. So does a YAML alias
 * (`*a`) used many times. Building that first spends the memory and the
 * time even though the answer is a 413 anyway.
 *
 * How: a cheap **lower bound** of the result size, from bytes every target
 * format must write: each string value and (for trees) each key, once per
 * place it appears. Quotes, escapes, indentation and tags only add to it,
 * so the real result is never smaller. If even the lower bound is over the
 * limit, the result surely is: `payload_too_large` without serializing.
 * Under the bound, the output stream still enforces the exact limit.
 *
 * The walk stops as soon as the bound passes the limit, so its cost is
 * bounded by the limit, not by the (possibly huge) expanded size.
 *
 * Imports stay side-effect free: this runs in a worker process.
 */

const RESULT_TOO_LARGE = 'The result is over the size limit';

/**
 * Lower bound for a tree (JSON, YAML, XML target).
 *
 * `string.length` (UTF-16 units) is never more than its UTF-8 bytes, and
 * O(1). Numbers, booleans and `null` count 1: every format writes at
 * least one character for them. Containers count 0 (XML writes nothing
 * for an array itself). A key counts unless its value is an empty array,
 * which XML doesn't write; `#text` counts 0 and `@name` without its `@`,
 * as XML writes them.
 */
export function checkTreeSize(maxBytes: number, data: JsonValue): JsonValue {
  let bytes = 0;
  // Iterative, so deep nesting can't overflow the stack.
  const pending: JsonValue[] = [data];
  while (pending.length > 0) {
    const value = pending.pop() as JsonValue;
    if (typeof value === 'string') {
      bytes += value.length;
    } else if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
    } else if (typeof value === 'object' && value !== null) {
      for (const [key, child] of Object.entries(value)) {
        if (!(Array.isArray(child) && child.length === 0)) {
          bytes += keyBytes(key);
        }
        pending.push(child);
      }
    } else {
      bytes += 1;
    }
    if (bytes > maxBytes) {
      throw tooLarge();
    }
  }
  return data;
}

/**
 * Lower bound for a table (CSV target): the header once, then every value.
 * Commas, quotes and line breaks only add to it.
 */
export function checkTableSize(maxBytes: number, table: CsvTable): CsvTable {
  let bytes = 0;
  for (const column of table.columns) {
    bytes += column.length;
  }
  for (const row of table.rows) {
    for (const column of table.columns) {
      bytes += row[column].length;
    }
    if (bytes > maxBytes) {
      throw tooLarge();
    }
  }
  if (bytes > maxBytes) {
    throw tooLarge();
  }
  return table;
}

/**
 * A `RangeError` from a writer: either the data is nested too deeply for
 * the serializer (a stack overflow → 400) or the result is longer than the
 * longest string V8 can build (`Invalid string length`, about 0.5–1 GiB).
 * The second is far over any result limit, so it is a 413, not a broken
 * file. (Mostly unreachable after the checks above, but e.g. JSON
 * indentation in a deep file grows faster than the bound counts.)
 */
export function rangeErrorToFormatError(error: RangeError): TextFormatError {
  if (error.message.includes('Invalid string length')) {
    return tooLarge();
  }
  return new TextFormatError('The data is nested too deeply');
}

function keyBytes(key: string): number {
  if (key === '#text') {
    return 0;
  }
  return key.startsWith('@') ? key.length - 1 : key.length;
}

function tooLarge(): TextFormatError {
  return new TextFormatError(
    RESULT_TOO_LARGE,
    TransformerErrorCode.PAYLOAD_TOO_LARGE,
  );
}
