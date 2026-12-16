import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { CsvError, parse } from 'csv-parse';
import { stringify } from 'csv-stringify/sync';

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

/** A parsed CSV file: the header and the records keyed by it. */
export interface CsvTable {
  /** Column names in file order: non-empty and unique. */
  columns: string[];
  /** One object per record; its keys are exactly `columns`. */
  rows: Record<string, string>[];
}

/**
 * Reads a whole CSV file.
 *
 * The bytes go through the strict UTF-8 decoder and into the parser as a
 * stream (Note 1), so the file is never one big string. The records are
 * still collected into `rows`, because the writers need the full table.
 *
 * Errors: an empty file (no header), a bad header, a record with another
 * field count, broken quotes or invalid UTF-8 → `TextFormatError`
 * (`bad_request`). The library's message is dropped: it quotes the file.
 */
export async function readCsv(
  input: AsyncIterable<Uint8Array>,
): Promise<CsvTable> {
  let columns: string[] | undefined;
  const rows: Record<string, string>[] = [];

  const parser = parse({
    // First row = header. The callback sees it before any record, so a bad
    // header fails before the rest of the file is read. The library
    // itself accepts an empty name and silently merges duplicates
    // (`a,a` keeps only the last value), so both are checked here.
    columns: (header: string[]) => {
      columns = checkHeader(header);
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
    await pipeline(
      Readable.from(decodeUtf8(input)),
      parser,
      async (records: AsyncIterable<Record<string, string>>) => {
        for await (const record of records) {
          rows.push(record);
        }
      },
    );
  } catch (error) {
    if (error instanceof CsvError) {
      throw new TextFormatError('The CSV file is invalid');
    }
    throw error;
  }

  if (columns === undefined) {
    throw new TextFormatError('The CSV file has no header row');
  }
  return { columns, rows };
}

/**
 * Writes a table as CSV text: the header row, then one row per record.
 *
 * Fields with a comma, a quote or a line break are quoted and inner quotes
 * are doubled (RFC 4180). Rows end with CRLF, as RFC 4180 says.
 *
 * The caller (the shape rules, task 7) builds `table` from JSON, XML or
 * YAML; this only checks that it is a valid table, so a mistake there
 * can't produce a CSV the reader would refuse.
 */
export function writeCsv(table: CsvTable): string {
  const columns = checkHeader(table.columns);
  for (const row of table.rows) {
    const keys = Object.keys(row);
    const sameKeys =
      keys.length === columns.length &&
      columns.every((column) => Object.hasOwn(row, column));
    if (!sameKeys || keys.some((key) => typeof row[key] !== 'string')) {
      throw new TextFormatError('Every CSV row must have the same columns');
    }
  }

  return stringify(table.rows, {
    header: true,
    columns,
    record_delimiter: 'windows',
  });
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
