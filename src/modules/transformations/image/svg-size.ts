import { ImageFormatError } from './image-format-error';
import {
  IMAGE_MAX_PIXELS,
  IMAGE_MAX_SIDE,
  SVG_DEFAULT_SIDE,
} from './image-limits';
import type { SvgSizeParams } from './image-options';
import type { Attributes } from './svg-safety';

/**
 * How big an SVG is drawn (2.2 §1.3.2, plan task 7). Only numbers here: no
 * sharp and no XML, so every rule is easy to test.
 */

interface Size {
  width: number;
  height: number;
}

export interface SvgLayout extends Size {
  /**
   * Which part of the drawing fills the picture, as `x y width height`.
   * Without it a new width and height would only change the canvas: the
   * shapes would stay small in the corner instead of growing.
   */
  viewBox: string;
}

/** CSS units in px (96 px per inch). `em` and `%` have no fixed size. */
const PX_PER_UNIT: Record<string, number> = {
  '': 1,
  px: 1,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  pt: 96 / 72,
  pc: 16,
};

/** `12`, `12.5px`, `.5in`, `1e2mm`. */
const LENGTH = /^\+?((?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)([a-z]*)$/i;

/**
 * Works out the final size in whole px:
 *
 * | The client sent | Final size                                        |
 * | --------------- | ------------------------------------------------- |
 * | both sides      | exactly those                                     |
 * | one side        | the other one keeps the aspect ratio              |
 * | nothing         | the SVG's own size (see `intrinsicSize`)          |
 *
 * Throws `ImageFormatError` (`bad_request`) when the final size is over the
 * limits. An allowed `width: 4096` can still give a height over 4096. Only
 * the final size counts: an SVG has no pixels of its own, so one that says
 * 10000 × 10000 may be drawn smaller.
 */
export function layoutSvg(root: Attributes, wanted: SvgSizeParams): SvgLayout {
  const viewBox = parseViewBox(root.viewBox);
  const own = intrinsicSize(
    ownSide(root, 'width'),
    ownSide(root, 'height'),
    viewBox,
  );
  const { width, height } = finalSize(own, wanted);

  // Written so that a `NaN` or `Infinity` fails too.
  const allowed =
    width <= IMAGE_MAX_SIDE &&
    height <= IMAGE_MAX_SIDE &&
    width * height <= IMAGE_MAX_PIXELS;
  if (!allowed) {
    throw new ImageFormatError('The final image is too wide or too tall');
  }
  return {
    width,
    height,
    viewBox: viewBox ? root.viewBox : `0 0 ${own.width} ${own.height}`,
  };
}

/**
 * The size the SVG itself asks for, px, not rounded:
 *
 * 1. its `width` and `height` (see `ownSide`);
 * 2. a missing side comes from the `viewBox` aspect ratio;
 * 3. neither side: the size of the `viewBox` (Note 4 of the plan);
 * 4. no `viewBox` either: 1024 for each missing side.
 */
function intrinsicSize(
  width: number | undefined,
  height: number | undefined,
  viewBox: Size | undefined,
): Size {
  if (width !== undefined && height !== undefined) {
    return { width, height };
  }
  if (!viewBox) {
    return {
      width: width ?? SVG_DEFAULT_SIDE,
      height: height ?? SVG_DEFAULT_SIDE,
    };
  }
  if (width !== undefined) {
    return { width, height: (width * viewBox.height) / viewBox.width };
  }
  if (height !== undefined) {
    return { width: (height * viewBox.width) / viewBox.height, height };
  }
  return { width: viewBox.width, height: viewBox.height };
}

function finalSize(own: Size, { width, height }: SvgSizeParams): Size {
  if (width !== undefined && height !== undefined) {
    return { width, height };
  }
  if (width !== undefined) {
    return { width, height: toPixels((width * own.height) / own.width) };
  }
  if (height !== undefined) {
    return { width: toPixels((height * own.width) / own.height), height };
  }
  return { width: toPixels(own.width), height: toPixels(own.height) };
}

/** Whole px, at least 1: a very flat SVG still gives a picture. */
function toPixels(side: number): number {
  return Math.max(1, Math.round(side));
}

/**
 * One side the root `<svg>` asks for, px. `style="width:60px"` wins over
 * the attribute, as in CSS. A style with no fixed size (`width:100%`, usual
 * for pictures on a web page) leaves the attribute.
 *
 * Only the root's own `style` is read. A rule in a style sheet
 * (`<style>svg{width:60px}</style>`) is not: that needs a real CSS parser.
 */
function ownSide(
  root: Attributes,
  side: 'width' | 'height',
): number | undefined {
  return parseLength(styleValue(root.style, side)) ?? parseLength(root[side]);
}

/** The value of a property in a `style` attribute; the last one wins. */
function styleValue(
  style: string | undefined,
  property: string,
): string | undefined {
  let found: string | undefined;
  for (const declaration of (style ?? '').split(';')) {
    const [name, value] = declaration.split(':');
    if (name.trim().toLowerCase() === property) {
      // `60px !important` → `60px `
      found = value?.split('!')[0];
    }
  }
  return found;
}

/** A length in px, or `undefined` when it gives no fixed size. */
function parseLength(value: string | undefined): number | undefined {
  const match = LENGTH.exec(value?.trim() ?? '');
  if (!match) {
    return undefined;
  }
  const unit = match[2].toLowerCase();
  if (!Object.hasOwn(PX_PER_UNIT, unit)) {
    return undefined;
  }
  return positive(Number(match[1]) * PX_PER_UNIT[unit]);
}

/** `min-x min-y width height`, or `undefined` when it can't be used. */
function parseViewBox(value: string | undefined): Size | undefined {
  const numbers = (value?.trim() ?? '').split(/[\s,]+/).map(Number);
  if (numbers.length !== 4 || !numbers.every(Number.isFinite)) {
    return undefined;
  }
  const width = positive(numbers[2]);
  const height = positive(numbers[3]);
  return width !== undefined && height !== undefined
    ? { width, height }
    : undefined;
}

function positive(value: number): number | undefined {
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
