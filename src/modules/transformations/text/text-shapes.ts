import type { CsvTable } from './csv-format';
import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';

/**
 * Shape rules between the text formats (2.1 §1.3.2, plan task 7).
 *
 * The readers give two kinds of data: CSV is a table (`CsvTable`), JSON,
 * YAML and XML are a tree (`JsonValue`). The writers take the same kinds.
 * These functions connect a reader to a writer of another kind and refuse
 * data the target can't hold, so a transformer (task 8) is always
 * `read → reshape → write`:
 *
 * | from → to         | rule                                   |
 * | ----------------- | -------------------------------------- |
 * | CSV → JSON        | none: the CSV records are the array's objects |
 * | CSV → YAML        | `tableToRecords`: array of objects     |
 * | JSON/YAML → CSV   | `recordsToTable`: array of flat objects with the same keys |
 * | CSV → XML         | `tableToXml`: `rows → row → field name="…"` |
 * | XML → CSV         | `xmlToTable`: only that `rows/row/field` shape |
 * | JSON/YAML → XML   | `toXmlDocument`: one root element (Note 3) |
 * | XML → JSON/YAML   | none: `{ rootName: value }` with `@` / `#text` as read |
 * | JSON ↔ YAML       | none: the data keeps its types         |
 *
 * Every problem is a `TextFormatError` (`bad_request`): the file is valid
 * in its own format, but its shape doesn't fit the target.
 *
 * Imports stay side-effect free: this runs in a worker process.
 */

/** XML names of the CSV ↔ XML shape (theory: `rows`, `row`, `field name`). */
const XML_ROWS = 'rows';
const XML_ROW = 'row';
const XML_FIELD = 'field';
const XML_NAME = '@name';
const XML_TEXT = '#text';

/** XML names used when JSON/YAML data has no single root (Note 3). */
const XML_ROOT = 'root';
const XML_ITEM = 'item';

type JsonObject = { [key: string]: JsonValue };

/**
 * CSV → YAML: one object per record, keys in header order, values strings
 * (`001` stays `"001"`). CSV → JSON gives the same objects one by one, from
 * `readCsvRecords`.
 *
 * A header-only CSV gives `[]`: an empty array has no keys, so the header
 * is lost, and the reverse direction refuses `[]` (no columns).
 */
export function tableToRecords(table: CsvTable): JsonObject[] {
  // `Object.fromEntries`, not `row[key] = …`: a `__proto__` column stays an
  // ordinary key instead of setting the prototype.
  return table.rows.map((row) =>
    Object.fromEntries(table.columns.map((column) => [column, row[column]])),
  );
}

/**
 * JSON/YAML → CSV: the data must be a non-empty array of flat objects with
 * the same set of keys (theory: "an array of flat objects with identical
 * keys"). The first object's key order is the column order.
 *
 * A value must fit one cell: a string as is, a number or boolean as its
 * text (`1.5`, `true`), `null` as an empty cell. A nested object or array
 * is refused, never written as `[object Object]`.
 *
 * The header rules (non-empty, unique names) are checked by `writeCsv`.
 */
export function recordsToTable(data: JsonValue): CsvTable {
  if (!Array.isArray(data) || data.length === 0) {
    throw new TextFormatError('CSV needs a non-empty array of objects');
  }

  let columns: string[] | undefined;
  const rows: Record<string, string>[] = [];
  for (const item of data) {
    if (!isPlainObject(item)) {
      throw new TextFormatError('CSV needs a non-empty array of objects');
    }
    columns ??= Object.keys(item);
    if (!hasSameKeys(item, columns)) {
      throw new TextFormatError('Every CSV row must have the same keys');
    }
    rows.push(
      Object.fromEntries(
        columns.map((column) => [column, toCell(item[column])]),
      ),
    );
  }
  return { columns: columns as string[], rows };
}

/**
 * CSV → XML: `<rows><row><field name="column">value</field>…</row>…</rows>`.
 * Every row gets every field, in header order; an empty value is an empty
 * `<field name="…"/>`. A header-only CSV gives `<rows/>` (the header is
 * lost, as for JSON).
 */
export function tableToXml(table: CsvTable): JsonObject {
  if (table.rows.length === 0) {
    return { [XML_ROWS]: '' };
  }
  const rows = table.rows.map((row) => ({
    [XML_FIELD]: table.columns.map((column) => ({
      [XML_NAME]: column,
      [XML_TEXT]: row[column],
    })),
  }));
  return { [XML_ROWS]: { [XML_ROW]: rows } };
}

/**
 * XML → CSV: only the `rows/row/field` shape that `tableToXml` writes is
 * accepted (Note 3), because any other XML has no unambiguous table:
 * - the root is `<rows>` with only `<row>` children, at least one;
 * - a row has only `<field>` children, at least one, with unique names;
 * - a field has a `name` attribute and text only (no other attributes or
 *   child elements); an empty field is `""`;
 * - every row has the same set of names; the first row's order is the
 *   column order.
 *
 * The XML reader turns a single element into a value, not a one-item
 * array, so a single `<row>` or `<field>` is normalized here.
 */
export function xmlToTable(data: JsonValue): CsvTable {
  const rowsElement = isPlainObject(data) ? onlyChild(data, XML_ROWS) : null;
  if (!isPlainObject(rowsElement)) {
    throw new TextFormatError('XML for CSV needs <rows> with <row> elements');
  }
  const rowElements = asList(onlyChild(rowsElement, XML_ROW));
  if (rowElements.length === 0) {
    throw new TextFormatError('XML for CSV needs <rows> with <row> elements');
  }

  let columns: string[] | undefined;
  const rows: Record<string, string>[] = [];
  for (const rowElement of rowElements) {
    const fields = readRow(rowElement);
    columns ??= [...fields.keys()];
    if (
      fields.size !== columns.length ||
      columns.some((column) => !fields.has(column))
    ) {
      throw new TextFormatError('Every XML row must have the same fields');
    }
    rows.push(
      Object.fromEntries(
        columns.map((column) => [column, fields.get(column) as string]),
      ),
    );
  }
  return { columns: columns as string[], rows };
}

/**
 * JSON/YAML → XML: gives the data exactly one root element (Note 3: the
 * docs don't say which, so this rule is ours, pinned in tests and OpenAPI):
 * - an object with one element key and a non-array value already is a
 *   document and is kept: `{ "catalog": {…} }` → `<catalog>…</catalog>`.
 *   So XML → JSON → XML gives the same document back;
 * - an array goes into `<root>`, one `<item>` per element:
 *   `[1, 2]` → `<root><item>1</item><item>2</item></root>`;
 * - anything else (an object with several keys, a single key holding an
 *   array or an `@` / `#text` key, a scalar) goes into `<root>` as is.
 *
 * Keys that are not XML names, arrays inside arrays and the like are
 * refused by `writeXml`.
 */
export function toXmlDocument(data: JsonValue): JsonObject {
  if (isPlainObject(data)) {
    const keys = Object.keys(data);
    if (
      keys.length === 1 &&
      isElementKey(keys[0]) &&
      !Array.isArray(data[keys[0]])
    ) {
      return data;
    }
  }
  if (Array.isArray(data)) {
    return { [XML_ROOT]: { [XML_ITEM]: data } };
  }
  return { [XML_ROOT]: data };
}

/** Reads one `<row>` into `name → value`, in field order. */
function readRow(rowElement: JsonValue): Map<string, string> {
  const fieldElements = isPlainObject(rowElement)
    ? asList(onlyChild(rowElement, XML_FIELD))
    : [];
  if (fieldElements.length === 0) {
    throw new TextFormatError('An XML row needs <field> elements');
  }

  const fields = new Map<string, string>();
  for (const field of fieldElements) {
    if (!isPlainObject(field)) {
      throw new TextFormatError('An XML field needs a name attribute');
    }
    const name = field[XML_NAME];
    const text = field[XML_TEXT] ?? '';
    const onlyNameAndText = Object.keys(field).every(
      (key) => key === XML_NAME || key === XML_TEXT,
    );
    if (
      typeof name !== 'string' ||
      typeof text !== 'string' ||
      !onlyNameAndText
    ) {
      throw new TextFormatError('An XML field needs a name and text only');
    }
    if (fields.has(name)) {
      throw new TextFormatError('XML field names in a row must be unique');
    }
    fields.set(name, text);
  }
  return fields;
}

/**
 * The value of `name` if it is the element's only key; `null` otherwise
 * (another child, an attribute or text). An object is never a `JsonValue`
 * `null`, so `null` safely means "wrong shape".
 */
function onlyChild(element: JsonObject, name: string): JsonValue {
  const keys = Object.keys(element);
  return keys.length === 1 && keys[0] === name ? element[name] : null;
}

/**
 * One element or several: the XML reader gives a single element as a value
 * and repeated ones as an array. `null` (missing) is an empty list.
 */
function asList(value: JsonValue): JsonValue[] {
  if (value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

/** One CSV cell from a flat value; a nested value is refused. */
function toCell(value: JsonValue): string {
  if (value === null) {
    return '';
  }
  switch (typeof value) {
    case 'string':
      return value;
    case 'number':
    case 'boolean':
      return String(value);
    default:
      throw new TextFormatError('A CSV cell can not hold nested data');
  }
}

/** Whether `object` has exactly `keys`, in any order. */
function hasSameKeys(object: JsonObject, keys: string[]): boolean {
  return (
    Object.keys(object).length === keys.length &&
    keys.every((key) => Object.hasOwn(object, key))
  );
}

/** A child element, not an attribute or the text. */
function isElementKey(key: string): boolean {
  return key !== XML_TEXT && !key.startsWith('@');
}

function isPlainObject(value: unknown): value is JsonObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
