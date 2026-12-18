import { containsRepeatedKey } from '@/core/http/json-repeated-key';
import { isPlainObject } from '@/core/http/strict-json-body';
import { TransformationErrors } from '../transformation-errors';
import {
  IMAGE_MAX_SIDE,
  JPEG_DEFAULT_BACKGROUND,
  JPEG_DEFAULT_QUALITY,
} from './image-limits';
import type { ImageSourceFormat } from './image-source-format';

/** The two formats an image may be converted to (2.2 §1.3.1). */
export type ImageTargetFormat = 'png' | 'jpeg';

/** How to encode a JPEG. Both are always set: the defaults are filled in. */
export interface JpegParams {
  /** 1–100. */
  quality: number;
  /** `#RRGGBB`; replaces transparency. */
  background: string;
}

/**
 * The size the client asked for, px. A missing side has no default here: it
 * depends on the SVG's own size, which is known only after the SVG is read
 * (task 7).
 */
export interface SvgSizeParams {
  width?: number;
  height?: number;
}

/**
 * The validated `options`: `JpegParams` only for a JPEG target and
 * `SvgSizeParams` only for an SVG source.
 */
export type ImageParams = Partial<JpegParams> & SvgSizeParams;

type ImageOption = keyof ImageParams;

const MAX_QUALITY = 100;

/** `#RRGGBB`: no short `#fff`, no color names, no alpha. */
const HEX_COLOR = /^#[0-9a-f]{6}$/i;

/**
 * Validates the `options` text field of `POST /api/images/convert` (2.2
 * §1.3.2; plan task 4) and fills in the JPEG defaults.
 *
 * | Field        | Rule             | Only for     | Default   |
 * | ------------ | ---------------- | ------------ | --------- |
 * | `quality`    | integer 1–100    | a JPEG target | 85        |
 * | `background` | `#RRGGBB`        | a JPEG target | `#ffffff` |
 * | `width`      | integer 1–4096   | an SVG source | – (task 7) |
 * | `height`     | integer 1–4096   | an SVG source | – (task 7) |
 *
 * Everything else → **400**: invalid JSON (an empty string too), JSON that
 * is not an object, a repeated key, an unknown field, and a field that has
 * no effect in this direction. Silently ignoring `quality` for a PNG would
 * let the client believe it worked.
 *
 * Values are not converted: `"85"` is a string, not a number.
 *
 * The caller checks the direction first, so an unsupported pair is a 415
 * whatever its options are. The messages never repeat the client's text.
 */
export function parseImageOptions(
  raw: string | undefined,
  source: ImageSourceFormat,
  target: ImageTargetFormat,
): ImageParams {
  const options = raw === undefined ? {} : parseObject(raw);
  checkFields(options, allowedOptions(source, target));

  const params: ImageParams = {};
  if (target === 'jpeg') {
    params.quality =
      integerOption(options, 'quality', MAX_QUALITY) ?? JPEG_DEFAULT_QUALITY;
    params.background = colorOption(options) ?? JPEG_DEFAULT_BACKGROUND;
  }
  if (source === 'svg') {
    const width = integerOption(options, 'width', IMAGE_MAX_SIDE);
    const height = integerOption(options, 'height', IMAGE_MAX_SIDE);
    // A side that was not sent stays absent, not `undefined`.
    if (width !== undefined) {
      params.width = width;
    }
    if (height !== undefined) {
      params.height = height;
    }
  }
  return params;
}

function parseObject(raw: string): Record<string, unknown> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // The parser's message quotes the text, so it is dropped.
    throw TransformationErrors.badRequest('options must be valid JSON');
  }
  if (!isPlainObject(value)) {
    throw TransformationErrors.badRequest('options must be a JSON object');
  }
  // `JSON.parse` silently keeps the last of two equal keys.
  if (containsRepeatedKey(raw)) {
    throw TransformationErrors.badRequest('options must not repeat a key');
  }
  return value;
}

function allowedOptions(
  source: ImageSourceFormat,
  target: ImageTargetFormat,
): readonly ImageOption[] {
  return [
    ...(target === 'jpeg' ? (['quality', 'background'] as const) : []),
    ...(source === 'svg' ? (['width', 'height'] as const) : []),
  ];
}

function checkFields(
  options: Record<string, unknown>,
  allowed: readonly string[],
): void {
  if (Object.keys(options).every((name) => allowed.includes(name))) {
    return;
  }
  throw TransformationErrors.badRequest(
    allowed.length === 0
      ? 'This conversion has no options'
      : `This conversion allows only these options: ${allowed.join(', ')}`,
  );
}

/** An integer from 1 to `max`, or `undefined` when it was not sent. */
function integerOption(
  options: Record<string, unknown>,
  name: ImageOption,
  max: number,
): number | undefined {
  const value = options[name];
  if (value === undefined) {
    return undefined;
  }
  // `isInteger` is false for anything that is not a number.
  if (
    !Number.isInteger(value) ||
    (value as number) < 1 ||
    (value as number) > max
  ) {
    throw TransformationErrors.badRequest(
      `${name} must be an integer from 1 to ${max}`,
    );
  }
  return value as number;
}

function colorOption(options: Record<string, unknown>): string | undefined {
  const value = options.background;
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || !HEX_COLOR.test(value)) {
    throw TransformationErrors.badRequest(
      'background must be a color like #RRGGBB',
    );
  }
  return value;
}
