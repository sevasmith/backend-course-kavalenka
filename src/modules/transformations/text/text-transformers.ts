import type { Readable, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { ResultTooLargeError } from '../limited-file-write-stream';
import { TransformationType } from '../transformation.types';
import {
  TransformerErrorCode,
  type TransformLimits,
  type Transformer,
  type TransformerResult,
} from '../transformer.types';
import { readCsv, readCsvRecords, writeCsv } from './csv-format';
import { readJson, writeJson, writeJsonArray } from './json-format';
import { TextFormatError } from './text-format-error';
import {
  recordsToTable,
  tableToRecords,
  tableToXml,
  toXmlDocument,
  xmlToTable,
} from './text-shapes';
import { checkTableSize as table, checkTreeSize as tree } from './text-size';
import { encodeUtf8 } from './utf8-text';
import { readXml, writeXml } from './xml-format';
import { readYaml, writeYaml } from './yaml-format';

/**
 * The 12 text transformers (2.1, plan task 8), one per direction of
 * task.md's matrix.
 *
 * Every one is the same steps: the source reader, the shape rule
 * (task 7), the result size check and the target writer. The only difference is which functions
 * are chained, so each direction below is one line.
 *
 * They are plain objects in one file, built without Nest DI: the worker
 * process `require`s `modulePath` (this file) and picks the export whose
 * `source` and `target` match the job. So this file must stay free of
 * side effects and of `@/` alias imports.
 */

type TextFormat = 'csv' | 'json' | 'xml' | 'yaml';

/**
 * Reads the source bytes and returns the result text: whole, or in pieces
 * where the writer can work row by row. A piece is never cut inside a
 * character (it is a whole row or record).
 *
 * `max` is the result limit in bytes: the shaped data goes through
 * `tree(max, …)` or `table(max, …)` (a lower-bound size check,
 * `text-size.ts`) right before the writer, so a result that would expand
 * past the limit is a 413 before it is built. CSV → JSON has no whole data
 * to check: its writer stops at the limit by itself.
 */
type Convert = (
  input: AsyncIterable<Uint8Array>,
  max: number,
) => Promise<string | AsyncIterable<string>> | AsyncIterable<string>;

/**
 * The result goes to the output in chunks of about this size: a write per
 * CSV row would be a disk operation per row. Characters, not bytes.
 */
const CHUNK_LENGTH = 64 * 1024;

/**
 * What the client gets per target format. The service sends `contentType`
 * as is and names the file `converted.<extension>`.
 *
 * `charset` only where the media type defines it: `application/json`
 * (RFC 8259) and `application/yaml` (RFC 9512) are always UTF-8 and have
 * no `charset` parameter.
 *
 * Exported for the OpenAPI docs (`text-transformations-api-docs.ts`). It
 * has no `source`/`target`, so the worker's lookup skips it.
 */
export const TEXT_OUTPUT: Record<
  TextFormat,
  { contentType: string; extension: string }
> = {
  csv: { contentType: 'text/csv; charset=utf-8', extension: 'csv' },
  json: { contentType: 'application/json', extension: 'json' },
  xml: { contentType: 'application/xml; charset=utf-8', extension: 'xml' },
  yaml: { contentType: 'application/yaml', extension: 'yaml' },
};

// The only direction streamed from end to end: a JSON array of records can be
// written while the CSV is still being read.
export const csvToJson = textTransformer('csv', 'json', (input, max) =>
  writeJsonArray(readCsvRecords(input), max),
);
// XML and YAML collect the table first: `XMLBuilder.build` and `stringify`
// of `yaml` take one full tree and return one string, with no way to write
// record by record.
export const csvToXml = textTransformer('csv', 'xml', async (input, max) =>
  writeXml(tree(max, tableToXml(await readCsv(input)))),
);
export const csvToYaml = textTransformer('csv', 'yaml', async (input, max) =>
  writeYaml(tree(max, tableToRecords(await readCsv(input)))),
);

// … → CSV collects the source first: JSON, XML and YAML are parsed as one tree
// (Note 1), and every record must be known to have the first one's keys. Only
// the output is written row by row.
export const jsonToCsv = textTransformer('json', 'csv', async (input, max) =>
  writeCsv(table(max, recordsToTable(await readJson(input)))),
);
export const jsonToXml = textTransformer('json', 'xml', async (input, max) =>
  writeXml(tree(max, toXmlDocument(await readJson(input)))),
);
export const jsonToYaml = textTransformer('json', 'yaml', async (input, max) =>
  writeYaml(tree(max, await readJson(input))),
);

export const xmlToCsv = textTransformer('xml', 'csv', async (input, max) =>
  writeCsv(table(max, xmlToTable(await readXml(input)))),
);
export const xmlToJson = textTransformer('xml', 'json', async (input, max) =>
  writeJson(tree(max, await readXml(input))),
);
export const xmlToYaml = textTransformer('xml', 'yaml', async (input, max) =>
  writeYaml(tree(max, await readXml(input))),
);

export const yamlToCsv = textTransformer('yaml', 'csv', async (input, max) =>
  writeCsv(table(max, recordsToTable(await readYaml(input)))),
);
export const yamlToJson = textTransformer('yaml', 'json', async (input, max) =>
  writeJson(tree(max, await readYaml(input))),
);
export const yamlToXml = textTransformer('yaml', 'xml', async (input, max) =>
  writeXml(tree(max, toXmlDocument(await readYaml(input)))),
);

/**
 * All 12, in task.md's order (CSV → JSON … YAML → XML), which is the order
 * `GET /api/convert/formats` lists them in once registered (task 9).
 * An array has no `source`/`target`, so the worker's lookup skips it.
 */
export const TEXT_TRANSFORMERS: readonly Transformer<unknown>[] = [
  csvToJson,
  csvToXml,
  csvToYaml,
  jsonToCsv,
  jsonToXml,
  jsonToYaml,
  xmlToCsv,
  xmlToJson,
  xmlToYaml,
  yamlToCsv,
  yamlToJson,
  yamlToXml,
];

/**
 * Builds one direction on the `Transformer` contract.
 *
 * Text transformers take no parameters: `targetFormat` already picked the
 * direction and `save` is the service's business (2.4).
 *
 * Outcomes:
 * - a broken or wrongly shaped file (`TextFormatError`) → `error` with its
 *   safe code. Never thrown: a bad file is expected. A streamed direction
 *   can find the problem after some output: `output` is destroyed then, and
 *   its partial file is never sent and goes with the attempt's temporary
 *   folder;
 * - a result over the operation's limit → `payload_too_large`, in two
 *   places: before writing, when a lower bound of its size is already over
 *   `maxOutputBytes` (so a small file that expands into gigabytes never
 *   gets built), and while writing, at the exact limit (`encodeResult`);
 * - anything else (a bug, a disk error) is thrown, and the runner records a
 *   neutral code without the message.
 */
function textTransformer(
  source: TextFormat,
  target: TextFormat,
  convert: Convert,
): Transformer<unknown> {
  const { contentType, extension } = TEXT_OUTPUT[target];

  return {
    type: TransformationType.FILE,
    source,
    target,
    modulePath: __filename,

    async transform(
      input: Readable,
      _params: unknown,
      output: Writable,
      { maxOutputBytes }: TransformLimits,
    ): Promise<TransformerResult> {
      const written = { bytes: 0 };
      try {
        // Reads only as fast as `output` can write. Resolves once the bytes
        // are flushed, so `success` means a complete file. On any error it
        // destroys both streams, which frees their file handles.
        await pipeline(
          input,
          (source: AsyncIterable<Uint8Array>) =>
            encodeResult(
              convert(source, maxOutputBytes),
              maxOutputBytes,
              written,
            ),
          output,
        );
      } catch (error) {
        if (error instanceof TextFormatError) {
          return { outcome: 'error', code: error.code };
        }
        if (error instanceof ResultTooLargeError) {
          return {
            outcome: 'error',
            code: TransformerErrorCode.PAYLOAD_TOO_LARGE,
          };
        }
        throw error;
      }
      return {
        outcome: 'success',
        contentType,
        extension,
        size: written.bytes,
      };
    },
  };
}

/**
 * The result text as UTF-8 chunks of about `CHUNK_LENGTH`, counted into
 * `written`.
 *
 * Over `maxBytes` nothing more is written, but the text is still read to its
 * end before the `ResultTooLargeError`. So the answer doesn't depend on how
 * far the output got: a broken row or a lone surrogate (`encodeUtf8`) after
 * the limit is still a 400, not a 413.
 */
async function* encodeResult(
  result: ReturnType<Convert>,
  maxBytes: number,
  written: { bytes: number },
): AsyncGenerator<Buffer> {
  const text = await result;
  let pending = '';
  for await (const piece of typeof text === 'string' ? [text] : text) {
    pending += piece;
    if (pending.length < CHUNK_LENGTH) {
      continue;
    }
    const chunk = encodeUtf8(pending);
    pending = '';
    written.bytes += chunk.length;
    if (written.bytes <= maxBytes) {
      yield chunk;
    }
  }

  const rest = encodeUtf8(pending);
  written.bytes += rest.length;
  if (written.bytes > maxBytes) {
    throw new ResultTooLargeError(maxBytes);
  }
  yield rest;
}
