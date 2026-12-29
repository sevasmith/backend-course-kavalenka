import { applyDecorators } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  DEFAULT_TEXT_INPUT_MAX_BYTES,
  MAX_TEXT_RESULT_BYTES,
} from '@/core/config/config.validation';
import {
  ApiTransformationErrors,
  ApiTransformationFileBody,
  ApiTransformationFormatsResponse,
  ApiTransformedFileResponse,
  TRANSFORMATION_SAVE_FIELD,
} from '../transformations-api-docs';
import { TEXT_FORMATS } from './text-transformation.operation';
import { TEXT_OUTPUT } from './text-transformers';

const MIB = 1024 * 1024;

/** The tag of both 2.1 routes in Swagger UI. */
const TAG = 'Transformations';

/**
 * The representation rules (2.1 §1.3.2) exactly as `text-shapes.ts` and the
 * format readers/writers implement them. The root rules for JSON/YAML → XML
 * and the shape XML → CSV accepts are our own choice (plan Note 3), pinned
 * in the tests and here.
 */
const REPRESENTATION_RULES = [
  '**Representation rules**',
  '',
  '- **CSV:** the first row is a required header with non-empty, unique ' +
    'names; every record has as many fields as the header. Values stay ' +
    'strings (`001` stays `"001"`).',
  '- **CSV → JSON/YAML:** an array of objects, one per record, keys in ' +
    'header order. A header-only CSV gives `[]`.',
  '- **JSON/YAML → CSV:** only a non-empty array of flat objects with the ' +
    "same keys; the first object's key order is the column order. A number " +
    'or boolean becomes its text, `null` an empty cell; nested data → 400.',
  '- **CSV ↔ XML:** `<rows><row><field name="column">value</field>…</row>…</rows>`. ' +
    'XML → CSV accepts only this shape: `<rows>` with only `<row>` ' +
    'children, a row with only `<field>` children with unique `name` ' +
    'attributes and text only, the same names in every row.',
  '- **XML → JSON/YAML:** `{ "rootName": value }`; an attribute is a key ' +
    '`@name`, the text is `#text`, a repeated element is an array (a single ' +
    'one stays a value), an element with only text is a string, an empty ' +
    'one `""`. Every value is a string; comments are not kept. No DTD or ' +
    'entities other than the five predefined ones.',
  '- **JSON/YAML → XML:** an object with one element key and a non-array ' +
    'value is the root element; an array becomes ' +
    '`<root><item>…</item>…</root>`; anything else goes inside `<root>`. ' +
    'Same `@` / `#text` convention; numbers and booleans become text, ' +
    '`null` an empty element; a key that is not an XML name → 400.',
  '- **JSON ↔ YAML:** data types are kept; comments, anchors and ' +
    'formatting are not. Duplicate keys and custom YAML tags → 400.',
].join('\n');

/** "CSV → JSON, CSV → XML, …" in the §1.3.3 order, for the 415 text. */
const DIRECTIONS = TEXT_FORMATS.flatMap((source) =>
  TEXT_FORMATS.filter((target) => target !== source).map(
    (target) => `${source.toUpperCase()} → ${target.toUpperCase()}`,
  ),
).join(', ');

/** OpenAPI for `POST /api/convert` (2.1 §1.3.1, §1.3.2, §1.4). */
export const ApiConvertTextDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: 'Convert a text file between CSV, JSON, XML and YAML',
      description:
        'Needs `transformations@convert` (checked before the file is ' +
        `read). Input limit per format: ${DEFAULT_TEXT_INPUT_MAX_BYTES / MIB} ` +
        'MiB by default (`TRANSFORMATION_TEXT_<FORMAT>_MAX_BYTES`); result ' +
        `at most ${MAX_TEXT_RESULT_BYTES / MIB} MiB; 30 s at most. Every ` +
        'attempt that reaches the parser is recorded in the history.\n\n' +
        REPRESENTATION_RULES,
    }),
    ApiTransformationFileBody({
      description:
        'A CSV, JSON, XML or YAML file: the extension (`.csv`, `.json`, ' +
        '`.xml`, `.yaml` or `.yml`) decides the source format, the MIME ' +
        'type must not contradict it. UTF-8, a leading BOM is allowed.',
      fields: {
        targetFormat: {
          type: 'string',
          enum: [...TEXT_FORMATS],
          description:
            'Must differ from the source format (same → 400). Missing → ' +
            '400, any other value → 415.',
        },
        save: TRANSFORMATION_SAVE_FIELD,
      },
      requiredFields: ['targetFormat'],
    }),
    ApiTransformedFileResponse({
      contentTypes: Object.values(TEXT_OUTPUT).map(
        ({ contentType }) => contentType,
      ),
      exampleFileName: 'converted.json',
    }),
    ApiTransformationErrors({
      maxFileBytes: DEFAULT_TEXT_INPUT_MAX_BYTES,
      badRequest:
        'invalid UTF-8 or syntax, a DTD or unknown entity in XML, a custom ' +
        'YAML tag, duplicate keys, `targetFormat` missing or the same as ' +
        'the source, `save` not `true` / `false`, or a structure the ' +
        'target can not hold (see the representation rules)',
      supported: `${DIRECTIONS}; \`targetFormat\` one of ${TEXT_FORMATS.join(', ')}`,
    }),
  );

/** OpenAPI for `GET /api/convert/formats` (2.1 §1.3.3). */
export const ApiTextFormatsDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: 'List the supported text conversion directions',
      description:
        'Built from the registered transformers: each source format with ' +
        'the formats `POST /api/convert` can turn it into.',
    }),
    ApiTransformationFormatsResponse({
      description: 'Four source formats with three targets each.',
      sources: TEXT_FORMATS,
      targets: TEXT_FORMATS,
      example: TEXT_FORMATS.map((source) => ({
        source,
        target: TEXT_FORMATS.filter((target) => target !== source),
      })),
    }),
  );
