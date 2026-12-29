import { pipeline, Readable } from 'node:stream';

import { CsvError, parse } from 'csv-parse';
import { stringify } from 'csv-stringify';

import { TextFormatError } from './text-format-error';
import { decodeUtf8 } from './utf8-text';

/**
 * CSV reader and writer (2.1 "CSV", plan task 4).
 *
 * CSV is a table: the first row is the header, every other row is a record
 * with one value per column. Values are always strings: `001` stays `"001"`
 * (the library's `cast` stays off).
 *
 * Quotes, commas and line breaks inside fields follow RFC 4180 and are
 * handled by `csv-parse` / `csv-stringify`, never by hand (`split(',')`
 * breaks on `"a, b"`).
 *
 * Imports stay side-effect free: this runs in a worker process.
 */

/** One CSV record: its keys are exactly the columns, in header order. */
export type CsvRecord = Record<string, string>;

/** A parsed CSV file: the header and the records keyed by it. */
export interface CsvTable {
  /** Column names in file order: non-empty and unique. */
  columns: string[];
  /** One object per record; its keys are exactly `columns`. */
  rows: CsvRecord[];
}

/**
 * Reads a CSV file record by record, for a target that is written the same
 * way (CSV → JSON): neither the file nor the records are ever all in memory
 * (Note 1). The parser waits when the consumer is slow, and stopping early
 * closes the whole chain, `input` included.
 *
 * `onHeader` gets the columns before the first record.
 *
 * A bad record can come after many good ones, so the consumer must drop
 * what it made of them when this throws.
 *
 * Errors: an empty file (no header), a bad header, a record with another
 * field count, broken quotes or invalid UTF-8 → `TextFormatError`
 * (`bad_request`). The library's message is dropped: it quotes the file.
 */
export async function* readCsvRecords(
  input: AsyncIterable<Uint8Array>,
  onHeader?: (columns: string[]) => void,
): AsyncGenerator<CsvRecord> {
  let hasHeader = false;

  const parser = parse({
    // First row = header. The callback sees it before any record, so a bad
    // header fails before the rest of the file is read. The library
    // itself accepts an empty name and silently merges duplicates
    // (`a,a` keeps only the last value), so both are checked here.
    columns: (header: string[]) => {
      const columns = checkHeader(header);
      hasHeader = true;
      onHeader?.(columns);
      return columns;
    },
    // Defaults spelled out, because they are the rules of the task:
    // - no type casting: every value stays a string;
    // - no trimming: spaces are part of the value;
    // - every record must have as many fields as the header. An empty
    //   line is a record too (one empty field), so it is an error unless
    //   the table has a single column.
    cast: false,
    trim: false,
    relax_column_count: false,
    skip_empty_lines: false,
  });

  try {
    // An error of the input destroys the parser with it, so the loop throws
    // it: the callback has nothing left to do.
    pipeline(Readable.from(decodeUtf8(input)), parser, () => undefined);
    for await (const record of parser as AsyncIterable<CsvRecord>) {
      yield record;
    }
  } catch (error) {
    if (error instanceof CsvError) {
      throw new TextFormatError('The CSV file is invalid');
    }
    throw error;
  }

  if (!hasHeader) {
    throw new TextFormatError('The CSV file has no header row');
  }
}

/**
 * Reads a whole CSV file into a table, for the writers that need all the
 * records at once (XML, YAML). Same rules and errors as `readCsvRecords`.
 */
export async function readCsv(
  input: AsyncIterable<Uint8Array>,
): Promise<CsvTable> {
  let columns: string[] = [];
  const rows: CsvRecord[] = [];
  for await (const record of readCsvRecords(input, (header) => {
    columns = header;
  })) {
    rows.push(record);
  }
  return { columns, rows };
}

/**
 * Writes a table as CSV text, row by row: the header row, then one row per
 * record. The next row is made only when the consumer asks for more, so the
 * whole text is never in memory.
 *
 * Fields with a comma, a quote or a line break are quoted and inner quotes
 * are doubled (RFC 4180). Rows end with CRLF, as RFC 4180 says.
 *
 * The caller (the shape rules, task 7) builds `table` from JSON, XML or
 * YAML; this only checks that it is a valid table, so a mistake there
 * can't produce a CSV the reader would refuse. A bad row is found when its
 * turn comes, after the rows before it: the consumer must drop those.
 *
 * It takes a full table and not a stream of rows, because every source of a
 * CSV (JSON, XML, YAML) is parsed as one tree anyway, and the shape rules
 * check all its records against the first one before any output.
 */
export async function* writeCsv(table: CsvTable): AsyncGenerator<string> {
  const columns = checkHeader(table.columns);
  const text = pipeline(
    Readable.from(checkedRows(table.rows, columns)),
    stringify({
      header: true,
      columns,
      record_delimiter: 'windows',
      // Text and not bytes: the library would encode a lone surrogate as
      // U+FFFD, before `encodeUtf8` can refuse it.
      readableObjectMode: true,
    }),
    // Any error reaches the loop below.
    () => undefined,
  );
  yield* text as AsyncIterable<string>;
}

/** Passes the rows on, each with exactly the columns and only strings. */
function* checkedRows(
  rows: CsvRecord[],
  columns: string[],
): Generator<CsvRecord> {
  for (const row of rows) {
    const keys = Object.keys(row);
    const sameKeys =
      keys.length === columns.length &&
      columns.every((column) => Object.hasOwn(row, column));
    if (!sameKeys || keys.some((key) => typeof row[key] !== 'string')) {
      throw new TextFormatError('Every CSV row must have the same columns');
    }
    yield row;
  }
}

/** The header rules: at least one column, names non-empty and unique. */
function checkHeader(header: string[]): string[] {
  if (header.length === 0 || header.some((name) => name === '')) {
    throw new TextFormatError('CSV column names must not be empty');
  }
  if (new Set(header).size !== header.length) {
    throw new TextFormatError('CSV column names must be unique');
  }
  return header;
}
