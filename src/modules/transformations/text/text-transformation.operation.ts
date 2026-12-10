import { Injectable } from '@nestjs/common';

import { ConfigService } from '@/core/config/config.service';
import { TransformationErrors } from '../transformation-errors';
import type {
  PreparedTransformation,
  ReceivedUpload,
  TransformationOperation,
} from '../transformation.service';
import { TransformationType } from '../transformation.types';
import type { TransformationUploadRules } from '../transformation-upload';

/** The four text formats of 2.1, in the order of the §1.3.3 list. */
export const TEXT_FORMATS = ['csv', 'json', 'xml', 'yaml'] as const;
export type TextFormat = (typeof TEXT_FORMATS)[number];

/** The text fields `POST /api/convert` accepts; any other → 400. */
export type TextField = 'targetFormat' | 'save';
const TEXT_FIELDS: readonly TextField[] = ['targetFormat', 'save'];

/** The text transformers take no parameters. */
export type TextParams = Record<string, never>;

/**
 * The extension decides the source format (§1.3.1): the content itself is
 * checked later by the format's library.
 */
const FORMAT_BY_EXTENSION: Record<string, TextFormat> = {
  csv: 'csv',
  json: 'json',
  xml: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
};

/**
 * MIME types a client may send for each format. The MIME is only the
 * client's claim, so it is a second check: it may confirm the extension or
 * say nothing, but it must not name something else (→ 415).
 *
 * - `application/vnd.ms-excel`: browsers on Windows send it for `.csv`.
 * - YAML had no registered type until RFC 9512 (2024), so the older
 *   unofficial ones are still common.
 */
const MIME_TYPES: Record<TextFormat, readonly string[]> = {
  csv: ['text/csv', 'application/csv', 'application/vnd.ms-excel'],
  json: ['application/json'],
  xml: ['application/xml', 'text/xml'],
  yaml: ['application/yaml', 'application/x-yaml', 'text/yaml', 'text/x-yaml'],
};

/**
 * MIME types that say nothing about the format: curl and many clients send
 * `application/octet-stream` for a file they don't know, some `text/plain`.
 * Refusing them would refuse valid files, so they defer to the extension.
 */
const NEUTRAL_MIME_TYPES: readonly string[] = [
  '',
  'application/octet-stream',
  'text/plain',
];

/**
 * The text part of `POST /api/convert` (2.1, plan task 10): what the common
 * flow (2.0) can't know about text files. It checks the request and decides
 * the direction; parsing the file is the transformer's job.
 *
 * | Check                                         | Error |
 * | --------------------------------------------- | ----- |
 * | a field other than `targetFormat` and `save`  | 400 (upload reader) |
 * | no extension or not `.csv/.json/.xml/.yaml/.yml` | 415 |
 * | the MIME names another format                 | 415   |
 * | the file is over its format's input limit     | 413   |
 * | `targetFormat` missing or empty               | 400   |
 * | `targetFormat` not `csv/json/xml/yaml`        | 415   |
 * | `targetFormat` same as the source             | 400   |
 * | `save` not `true` or `false`                  | 400   |
 *
 * All of these run before the library, so a refused request gets no
 * history row (2.0: only attempts that reached the library are recorded).
 */
@Injectable()
export class TextTransformationOperation implements TransformationOperation<
  TextField,
  TextParams
> {
  readonly type = TransformationType.FILE;
  readonly upload: TransformationUploadRules<TextField>;
  readonly maxOutputBytes: number;
  private readonly maxInputBytes: Record<TextFormat, number>;

  constructor(config: ConfigService) {
    this.maxInputBytes = {
      csv: config.get('TRANSFORMATION_TEXT_CSV_MAX_BYTES'),
      json: config.get('TRANSFORMATION_TEXT_JSON_MAX_BYTES'),
      xml: config.get('TRANSFORMATION_TEXT_XML_MAX_BYTES'),
      yaml: config.get('TRANSFORMATION_TEXT_YAML_MAX_BYTES'),
    };
    this.upload = {
      // The format is known only from the file name, after the upload
      // started, so the reader stops at the largest of the four limits and
      // `prepare` checks the exact one for the detected format.
      maxFileBytes: Math.max(...Object.values(this.maxInputBytes)),
      fields: TEXT_FIELDS,
    };
    this.maxOutputBytes = config.get('TRANSFORMATION_TEXT_RESULT_MAX_BYTES');
  }

  prepare({
    upload,
  }: ReceivedUpload<TextField>): PreparedTransformation<TextParams> {
    const source = sourceFormatOf(upload.extension);
    checkMimeType(source, upload.mimetype);

    const maxBytes = this.maxInputBytes[source];
    if (upload.size > maxBytes) {
      throw TransformationErrors.payloadTooLarge(
        `The file must be at most ${maxBytes} bytes`,
      );
    }

    return {
      source,
      target: targetFormatOf(upload.fields.targetFormat, source),
      params: {},
      save: saveFlagOf(upload.fields.save),
    };
  }
}

function sourceFormatOf(extension: string | null): TextFormat {
  const format =
    extension !== null && Object.hasOwn(FORMAT_BY_EXTENSION, extension)
      ? FORMAT_BY_EXTENSION[extension]
      : undefined;
  if (!format) {
    throw TransformationErrors.unsupportedMediaType(
      'The file must be .csv, .json, .xml, .yaml or .yml',
    );
  }
  return format;
}

function checkMimeType(source: TextFormat, mimetype: string): void {
  // `text/csv; charset=utf-8` → `text/csv`
  const type = mimetype.split(';')[0].trim().toLowerCase();
  if (NEUTRAL_MIME_TYPES.includes(type) || MIME_TYPES[source].includes(type)) {
    return;
  }
  throw TransformationErrors.unsupportedMediaType(
    'The file type does not match its extension',
  );
}

function targetFormatOf(
  value: string | undefined,
  source: TextFormat,
): TextFormat {
  if (value === undefined || value === '') {
    throw TransformationErrors.badRequest('targetFormat is required');
  }
  if (!isTextFormat(value)) {
    throw TransformationErrors.unsupportedMediaType(
      'targetFormat must be csv, json, xml or yaml',
    );
  }
  if (value === source) {
    throw TransformationErrors.badRequest(
      'targetFormat must differ from the source format',
    );
  }
  return value;
}

/** `save` is optional: missing means `false`. What it does comes in 2.4. */
function saveFlagOf(value: string | undefined): boolean {
  if (value === undefined || value === 'false') {
    return false;
  }
  if (value === 'true') {
    return true;
  }
  throw TransformationErrors.badRequest('save must be true or false');
}

function isTextFormat(value: string): value is TextFormat {
  return (TEXT_FORMATS as readonly string[]).includes(value);
}
