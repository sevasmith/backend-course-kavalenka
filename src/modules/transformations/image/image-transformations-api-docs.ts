import { applyDecorators } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';

import {
  DEFAULT_IMAGE_INPUT_MAX_BYTES,
  DEFAULT_IMAGE_RESULT_MAX_BYTES,
} from '@/core/config/config.validation';
import type { TransformationFormats } from '../transformer.registry';
import {
  ApiTransformationErrors,
  ApiTransformationFileBody,
  ApiTransformationFormatsResponse,
  ApiTransformedFileResponse,
  TRANSFORMATION_SAVE_FIELD,
} from '../transformations-api-docs';
import {
  IMAGE_MAX_PIXELS,
  IMAGE_MAX_SIDE,
  JPEG_DEFAULT_BACKGROUND,
  JPEG_DEFAULT_QUALITY,
  SVG_DEFAULT_SIDE,
} from './image-limits';
import type { ImageTargetFormat } from './image-options';
import { IMAGE_OUTPUT } from './image-output';
import { IMAGE_TRANSFORMERS } from './image-transformers.registrar';

const MIB = 1024 * 1024;

/** The Swagger UI tag of the 2.1 and 2.2 routes, so they show together. */
const TAG = 'Transformations';

/** `16,777,216`: the pixel limit as the docs write it. */
const MAX_PIXELS = IMAGE_MAX_PIXELS.toLocaleString('en-US');

const TARGET_FORMATS = Object.keys(IMAGE_OUTPUT) as ImageTargetFormat[];

/**
 * The direction list in registration order (§1.3.4: `png`, `jpeg`, `svg`),
 * the same grouping `TransformerRegistry.formats` does at runtime.
 */
const FORMATS: TransformationFormats[] = IMAGE_TRANSFORMERS.reduce<
  TransformationFormats[]
>((list, { source, target }) => {
  const entry = list.find((item) => item.source === source);
  if (entry) {
    entry.target.push(target);
  } else {
    list.push({ source, target: [target] });
  }
  return list;
}, []);

const SOURCE_FORMATS = FORMATS.map(({ source }) => source);

/** "PNG → JPEG, JPEG → PNG, …" in the §1.3.4 order, for the 415 text. */
const DIRECTIONS = IMAGE_TRANSFORMERS.map(
  ({ source, target }) => `${source.toUpperCase()} → ${target.toUpperCase()}`,
).join(', ');

/**
 * The `options` rules (§1.3.2) as `parseImageOptions` checks them, and the
 * SVG rules as `svg-size.ts` and `svg-safety.ts` apply them.
 */
const OPTIONS_RULES = [
  '**`options`** (an optional JSON object, sent as a text field)',
  '',
  '| Field | Rule | Only for | Default |',
  '| --- | --- | --- | --- |',
  `| \`quality\` | integer 1–100 | a JPEG target | ${JPEG_DEFAULT_QUALITY} |`,
  `| \`background\` | \`#RRGGBB\` | a JPEG target | \`${JPEG_DEFAULT_BACKGROUND}\` |`,
  `| \`width\` | integer 1–${IMAGE_MAX_SIDE} | an SVG source | see below |`,
  `| \`height\` | integer 1–${IMAGE_MAX_SIDE} | an SVG source | see below |`,
  '',
  'Invalid JSON, not an object, a repeated key, an unknown field or one ' +
    'that does not apply to the direction (e.g. `quality` for a PNG ' +
    'target) → 400. Values are not converted: `"85"` is a string → 400.',
].join('\n');

const IMAGE_RULES = [
  '**Images**',
  '',
  `- The source and the result are at most ${IMAGE_MAX_SIDE} px per side ` +
    `and ${MAX_PIXELS} pixels; checked before decoding or drawing → 400.`,
  '- The EXIF orientation is applied; the result is re-encoded without ' +
    'the original metadata (EXIF, GPS).',
  '- JPEG has no transparency: it is filled with `background`.',
  '- **SVG size:** both `width` and `height` give exactly that size; one ' +
    'of them keeps the aspect ratio; none uses the size of the SVG itself ' +
    `(its \`width\`/\`height\`, else its \`viewBox\`), else ${SVG_DEFAULT_SIDE}×` +
    `${SVG_DEFAULT_SIDE}.`,
  '- **SVG safety:** parsed without a DTD, external entities or network ' +
    'access (a DTD, an unknown entity or broken XML → 400). `script`, ' +
    '`foreignObject`, event handlers (`onload`) and external resources ' +
    '(links, images, CSS `url()` and `@import`) are removed before drawing. ' +
    'The SVG itself is never returned.',
].join('\n');

/** OpenAPI for `POST /api/images/convert` (2.2 §1.3.1, §1.3.2, §1.4). */
export const ApiConvertImageDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: 'Convert a PNG, JPEG or SVG image to PNG or JPEG',
      description:
        'Needs `transformations@convert` (checked before the file is ' +
        `read). Directions: ${DIRECTIONS}. Input limit per format: ` +
        `${DEFAULT_IMAGE_INPUT_MAX_BYTES / MIB} MiB by default ` +
        '(`TRANSFORMATION_IMAGE_<FORMAT>_MAX_BYTES`); result at most ' +
        `${DEFAULT_IMAGE_RESULT_MAX_BYTES / MIB} MiB by default ` +
        '(`TRANSFORMATION_IMAGE_RESULT_MAX_BYTES`); 30 s at most. Every ' +
        'attempt that reaches the image library is recorded in the ' +
        'history.\n\n' +
        OPTIONS_RULES +
        '\n\n' +
        IMAGE_RULES,
    }),
    ApiTransformationFileBody({
      description:
        'A PNG, JPEG or SVG file: the extension (`.png`, `.jpg`, `.jpeg` ' +
        'or `.svg`) decides the source format; the MIME type must not ' +
        'contradict it and the content must start like that format.',
      fields: {
        targetFormat: {
          type: 'string',
          enum: [...TARGET_FORMATS],
          description:
            'Missing → 400; any other value, or the source format itself ' +
            '(`png` → `png`), → 415.',
        },
        options: {
          type: 'string',
          description:
            'Optional JSON object; the fields allowed depend on the ' +
            'direction (see the rules above).',
          example: JSON.stringify({ quality: 90, background: '#000000' }),
        },
        save: TRANSFORMATION_SAVE_FIELD,
      },
      requiredFields: ['targetFormat'],
    }),
    ApiTransformedFileResponse({
      contentTypes: Object.values(IMAGE_OUTPUT).map(
        ({ contentType }) => contentType,
      ),
      exampleFileName: `converted.${IMAGE_OUTPUT.jpeg.extension}`,
    }),
    ApiTransformationErrors({
      maxFileBytes: DEFAULT_IMAGE_INPUT_MAX_BYTES,
      badRequest:
        'a corrupted image, invalid `options` (see the rules), an SVG with ' +
        'a DTD, an unknown entity or broken XML, a source or result over ' +
        `${IMAGE_MAX_SIDE} px per side or ${MAX_PIXELS} pixels, ` +
        '`targetFormat` missing, or `save` not `true` / `false`',
      supported: `${DIRECTIONS}; \`targetFormat\` one of ${TARGET_FORMATS.join(', ')}`,
      unavailable: 'the image library',
    }),
  );

/** OpenAPI for `GET /api/images/convert/formats` (2.2 §1.3.4). */
export const ApiImageFormatsDocs = () =>
  applyDecorators(
    ApiTags(TAG),
    ApiOperation({
      summary: 'List the supported image conversion directions',
      description:
        'Built from the registered transformers: each source format with ' +
        'the formats `POST /images/convert` can turn it into.',
    }),
    ApiTransformationFormatsResponse({
      description: 'Three source formats and their targets, four pairs.',
      sources: SOURCE_FORMATS,
      targets: TARGET_FORMATS,
      example: FORMATS,
    }),
  );
