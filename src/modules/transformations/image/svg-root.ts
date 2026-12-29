/** A BOM, allowed once at the very start of a text file. */
const BOM = '﻿';

const WHITESPACE = /[ \t\r\n]*/y;

/**
 * The start of the `svg` root element: `<svg>`, `<svg …`, `<svg/>` or with
 * a namespace prefix (`<svg:svg …`). XML names are case-sensitive, and the
 * last part makes sure the name ends there (`<svgfoo>` is not SVG).
 */
const SVG_TAG = /<(?:[\w.-]+:)?svg(?=[\s/>])/y;

/** A DTD names the root element first: `<!DOCTYPE svg PUBLIC …`. */
const SVG_DOCTYPE = /<!DOCTYPE\s+(?:[\w.-]+:)?svg(?=[\s[>])/y;

/**
 * Whether the text starts like an SVG document: the "signature" of a format
 * that has no fixed first bytes.
 *
 * Only the things XML allows before the root are skipped: a BOM, spaces,
 * `<?…?>` and comments. So an HTML page with an `<svg>` inside is not an SVG.
 *
 * This answers only "which format is it?", not "is it valid or safe?". A
 * `<!DOCTYPE svg …>` counts as SVG on purpose: the safety step (2.2 plan,
 * task 6) refuses it with **400**, while "not an SVG" would be **415**.
 *
 * It moves an index forward and never goes back, so a file made of a
 * thousand comments can't make it slow.
 */
export function startsWithSvgRoot(text: string): boolean {
  let position = text.startsWith(BOM) ? BOM.length : 0;

  for (;;) {
    position = skipWhitespace(text, position);
    let end: string;
    if (text.startsWith('<?', position)) {
      end = '?>';
    } else if (text.startsWith('<!--', position)) {
      end = '-->';
    } else {
      return (
        matchesAt(SVG_TAG, text, position) ||
        matchesAt(SVG_DOCTYPE, text, position)
      );
    }

    const endPosition = text.indexOf(end, position);
    if (endPosition === -1) {
      return false;
    }
    position = endPosition + end.length;
  }
}

function skipWhitespace(text: string, position: number): number {
  WHITESPACE.lastIndex = position;
  return position + (WHITESPACE.exec(text)?.[0].length ?? 0);
}

/** A sticky (`y`) regex matches only at `lastIndex`, it never searches on. */
function matchesAt(pattern: RegExp, text: string, position: number): boolean {
  pattern.lastIndex = position;
  return pattern.test(text);
}
