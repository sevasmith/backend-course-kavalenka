import { isScalar, parseDocument, stringify, visit, type Document } from 'yaml';

import { isJsonValue, type JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import { rangeErrorToFormatError } from './text-size';
import { readUtf8Text } from './utf8-text';

/**
 * YAML reader and writer (2.1 "JSON and YAML", plan task 6).
 *
 * Safe loading: the `yaml` library with the YAML 1.2 `core` schema only
 * makes plain data (maps, sequences, strings, numbers, booleans, `null`).
 * It never runs code or creates class instances. Three gaps are closed
 * here:
 * - an unknown tag (`!!js/function`, `!!python/object`, `!custom`) is only
 *   a warning and the value silently becomes a string, so any warning is
 *   an error;
 * - the library still resolves some YAML 1.1 tags (`!!binary` → a
 *   `Buffer`, `!!set` → a `Set`, `!!timestamp` → a `Date`);
 *   `resolveKnownTags: false` turns them into unknown tags, so they fail;
 * - keys and numbers JSON can't hold are rejected (see `checkJsonShape`).
 *
 * The result is the same `JsonValue` as the JSON reader returns, so
 * JSON ↔ YAML keeps types. Comments, anchors and formatting are not kept.
 *
 * Imports stay side-effect free: this runs in a worker process.
 */

const INVALID_YAML = 'The YAML file is invalid';

/**
 * Aliases (`*name`) are expanded into copies; a "billion laughs" file
 * nests them to blow up memory. Past this many the library stops (its
 * default, spelled out).
 */
const MAX_ALIAS_COUNT = 100;

/**
 * Reads a whole YAML file (Note 1: no streaming, the input limit protects
 * memory). Exactly one document.
 *
 * Errors: invalid UTF-8, an empty file (or only comments), invalid syntax,
 * several documents, a duplicate key, any tag outside the `core` schema,
 * a non-scalar key, `.inf` / `.nan`, too many aliases → `TextFormatError`
 * (`bad_request`). Library messages are dropped: they quote the file.
 */
export async function readYaml(
  input: AsyncIterable<Uint8Array>,
): Promise<JsonValue> {
  const text = await readUtf8Text(input);

  try {
    const document = parseDocument(text, {
      schema: 'core',
      resolveKnownTags: false,
      // The library's default; a duplicate key is an error, not "last wins".
      uniqueKeys: true,
      // No `<<` merge keys: in YAML 1.2 `<<` is an ordinary key.
      merge: false,
    });
    if (document.errors.length > 0 || document.warnings.length > 0) {
      throw new TextFormatError(INVALID_YAML);
    }
    // Empty or comments only: there is no data to convert.
    if (document.contents === null) {
      throw new TextFormatError('The YAML file is empty');
    }
    checkJsonShape(document);
    return document.toJS({ maxAliasCount: MAX_ALIAS_COUNT }) as JsonValue;
  } catch (error) {
    if (error instanceof TextFormatError) {
      throw error;
    }
    // `toJS` throws on a bad alias or the alias limit.
    throw new TextFormatError(INVALID_YAML);
  }
}

/**
 * Writes data as YAML 1.2 text, indented with 2 spaces. Strings that would
 * read back as another type (`"001"`, `"true"`, `"null"`) are quoted by
 * the library.
 *
 * Errors: anything that is not plain JSON data (`Infinity`, `undefined`, a
 * `Date`, a `Map` …) → `TextFormatError` (`bad_request`): `stringify`
 * would write it as `.inf` or a custom tag instead of failing.
 */
export function writeYaml(data: JsonValue): string {
  checkJsonData(data);
  try {
    return stringify(data, {
      schema: 'core',
      // A value used twice is written twice, not as `&anchor` / `*alias`.
      aliasDuplicateObjects: false,
      // No folding of long strings onto several lines.
      lineWidth: 0,
      indent: 2,
    });
  } catch (error) {
    // Nested too deep (a stack overflow → 400) or a result too long
    // for one string (→ 413).
    if (error instanceof RangeError) {
      throw rangeErrorToFormatError(error);
    }
    throw error;
  }
}

/**
 * What YAML allows but JSON data can't hold:
 * - a key that is a map, a sequence or an alias (`? [a, b]`): JS would
 *   turn it into the text `"[ a, b ]"`;
 * - two keys that become the same JS key (`1` and `"1"`, `null` and `""`):
 *   the library sees different keys, JS would keep only the last;
 * - `.inf`, `-.inf`, `.nan`: not JSON numbers.
 */
function checkJsonShape(document: Document): void {
  visit(document, {
    Map(_key, map) {
      const keys = new Set<string>();
      for (const pair of map.items) {
        const key: unknown = pair.key;
        // `null` is an empty key (`? ` alone); JS reads it as `""`.
        if (key !== null && !isScalar(key)) {
          throw new TextFormatError('A YAML key must be a scalar');
        }
        const jsKey = toJsKey(key === null ? null : key.value);
        if (keys.has(jsKey)) {
          throw new TextFormatError('The YAML file has a duplicate key');
        }
        keys.add(jsKey);
      }
    },
    Scalar(_key, scalar) {
      if (typeof scalar.value === 'number' && !Number.isFinite(scalar.value)) {
        throw new TextFormatError('The YAML file has a number out of range');
      }
    },
  });
}

/**
 * The JS key `toJS` makes from a scalar key: `null` → `""`, others as text.
 * The `core` schema only makes strings, numbers, booleans and `null`.
 */
function toJsKey(value: unknown): string {
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
      return String(value);
    default:
      if (value === null) {
        return '';
      }
      throw new TextFormatError('A YAML key must be a scalar');
  }
}

/**
 * The whole tree is plain JSON data. Iterative, so a deeply nested value
 * can't overflow the stack here.
 */
function checkJsonData(data: JsonValue): void {
  const pending: unknown[] = [data];
  while (pending.length > 0) {
    const value = pending.pop();
    if (!isJsonValue(value)) {
      throw new TextFormatError('The data is not a JSON value');
    }
    if (typeof value === 'object' && value !== null) {
      for (const item of Object.values(value)) {
        pending.push(item);
      }
    }
  }
}
