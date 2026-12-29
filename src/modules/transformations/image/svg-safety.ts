import { Readable } from 'node:stream';

import { XMLBuilder, XMLParser, XMLValidator } from 'fast-xml-parser';

import { readUtf8Text } from '../text/utf8-text';
import { createEntityDecoder } from '../text/xml-format';
import { ImageFormatError } from './image-format-error';

/**
 * The SVG safety step (2.2 §1.3.3, plan task 6): nothing that runs code or
 * loads a resource ever reaches the renderer.
 *
 * The file is parsed, the dangerous parts are left out, and a **new** SVG
 * is built from the rest. Cleaning the text with regular expressions would
 * be easy to trick (`&#106;avascript:`, a comment in the middle of a word);
 * here the renderer sees only what our own parser understood.
 *
 * | Found in the file                            | What happens      |
 * | -------------------------------------------- | ----------------- |
 * | a DTD, an unknown entity, broken XML         | 400               |
 * | `script`, `foreignObject`, XInclude          | element removed   |
 * | `on…` attributes (`onload`)                  | attribute removed |
 * | a link that is not `#id`                     | attribute removed |
 * | CSS `url()` that is not `#id`                | becomes `none`    |
 * | CSS `@import`                                | removed           |
 * | `<?xml-stylesheet?>` and comments            | not kept          |
 *
 * Remove or refuse? `task.md` says "removal", theory 2.2 says "forbidden,
 * 400". We follow `task.md` (Note 1 of the 2.2 plan).
 *
 * `data:` links are removed too: an SVG inside a `data:` link is drawn by
 * the renderer but would skip this check, and an image inside one would
 * skip the pixel limit.
 *
 * The renderer (sharp) is the second barrier: it gets the SVG as bytes and
 * loads no files or URLs (Note 2).
 *
 * Imports stay relative and side-effect free: this runs in a worker process.
 */

const TEXT_KEY = '#text';
const ATTRIBUTES_KEY = ':@';

/** Attribute names and their decoded values. */
export type Attributes = Record<string, string>;

/**
 * One node as `preserveOrder: true` gives it: `{ '#text': 'hi' }` or
 * `{ rect: [children], ':@': { width: '5' } }`.
 */
type XmlNode = Record<string, XmlNode[] | Attributes | string>;

/** Compared in lower case and without a prefix (`svg:script`). */
const FORBIDDEN_ELEMENTS: readonly string[] = [
  'script',
  'foreignobject',
  // XInclude: puts another file into this one.
  'include',
];

/** Attributes that hold a link: `href`, `xlink:href`, `src`. */
const LINK_ATTRIBUTES: readonly string[] = ['href', 'src'];

/** A comment; CSS closes an unfinished one at the end of the text. */
const CSS_COMMENT = /\/\*[^]*?(?:\*\/|$)/g;

/**
 * CSS `url(…)`, with or without quotes. The group is `#` for a reference
 * inside this file (`url(#gradient)`). CSS closes an unfinished `url(` at
 * the end of the text, so `$` counts as the end too.
 */
const CSS_URL = /url\(\s*["']?(#?)[^)]*(?:\)|$)/gi;

const CSS_IMPORT = /@import\s*(?:"[^"]*"|'[^']*')?[^;]*(?:;|$)/gi;

/** Anything external in CSS; see `isSafeCss`. */
const CSS_EXTERNAL = /url\((?!\s*["']?#)|@import/i;

/** `\75 ` or `\u`: CSS lets any character be written this way. */
const CSS_ESCAPE = /\\(?:([0-9a-f]{1,6})(?:\r\n|[ \t\r\n\f])?|([^]))/gi;

/** A cleaned SVG, not turned back into text yet. */
export interface SafeSvg {
  /**
   * The attributes of the root `<svg>`. The size step (`svg-size.ts`) reads
   * them, and the final size is written back here before `toBuffer()`.
   */
  rootAttributes: Attributes;
  /** The SVG as UTF-8 text for the renderer. */
  toBuffer(): Buffer;
}

/**
 * Returns a new, safe SVG with the same drawing.
 *
 * Throws `ImageFormatError` (`bad_request`) for invalid UTF-8, XML that is
 * not well-formed, a DTD, an unknown entity, tags nested more than 100
 * levels deep (the parser's limit), or a root that is not `svg`.
 */
export async function sanitizeSvg(data: Buffer): Promise<SafeSvg> {
  const nodes = await parse(data);

  const elements = nodes.filter((node) => !(TEXT_KEY in node));
  if (elements.length !== 1 || localName(elementName(elements[0])) !== 'svg') {
    throw new ImageFormatError('The SVG must have one svg root');
  }
  const [root] = cleanNodes(elements);
  return {
    rootAttributes: root[ATTRIBUTES_KEY] as Attributes,
    toBuffer: () => Buffer.from(createBuilder().build([root]), 'utf8'),
  };
}

async function parse(data: Buffer): Promise<XmlNode[]> {
  try {
    const text = await readUtf8Text(Readable.from([data]));
    // The parser alone is lenient: it reads `<a><b></a>`.
    if (XMLValidator.validate(text) === true) {
      return createParser().parse(text) as XmlNode[];
    }
  } catch {
    // The library's message is dropped: it may quote the file.
  }
  throw new ImageFormatError('The SVG is not valid or has a DTD');
}

function createParser(): XMLParser {
  return new XMLParser({
    // Later shapes cover earlier ones, so the order is part of the picture.
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    parseTagValue: false,
    parseAttributeValue: false,
    trimValues: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    // Refuses every DTD and decodes `&#104;`, so the checks below see the
    // real characters.
    entityDecoder: createEntityDecoder(),
  });
}

function createBuilder(): XMLBuilder {
  return new XMLBuilder({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    suppressEmptyNode: true,
    // Escapes `& < > " '` again.
    processEntities: true,
  });
}

/** Recursion is safe: the parser allows at most 100 levels. */
function cleanNodes(nodes: XmlNode[]): XmlNode[] {
  const result: XmlNode[] = [];
  for (const node of nodes) {
    if (TEXT_KEY in node) {
      result.push(node);
      continue;
    }
    const name = elementName(node);
    if (FORBIDDEN_ELEMENTS.includes(localName(name))) {
      continue;
    }
    const children = node[name] as XmlNode[];
    result.push({
      [name]:
        localName(name) === 'style'
          ? cleanStyleElement(children)
          : cleanNodes(children),
      [ATTRIBUTES_KEY]: cleanAttributes(
        (node[ATTRIBUTES_KEY] ?? {}) as Attributes,
      ),
    });
  }
  return result;
}

/**
 * The text is joined before the check: a comment or CDATA can split a word
 * (`@im<!-- -->port`), and the renderer would see it whole.
 */
function cleanStyleElement(children: XmlNode[]): XmlNode[] {
  const css = children
    .filter((node) => TEXT_KEY in node)
    .map((node) => node[TEXT_KEY] as string)
    .join('');
  return [{ [TEXT_KEY]: cleanCss(css) }];
}

function cleanAttributes(attributes: Attributes): Attributes {
  const result: Attributes = {};
  for (const [name, value] of Object.entries(attributes)) {
    if (name === 'xmlns' || name.startsWith('xmlns:')) {
      // A namespace only looks like a URL; nothing is loaded from it.
      result[name] = value;
    } else if (isAllowedAttribute(name, value)) {
      // Not only `style`: `fill`, `filter`, `mask` … take `url()` as well.
      result[name] = cleanCss(value);
    }
  }
  return result;
}

function isAllowedAttribute(name: string, value: string): boolean {
  const local = localName(name);
  if (local.startsWith('on')) {
    return false;
  }
  // `xml:base` would turn `#id` into a link to another file.
  if (name === 'xml:base') {
    return false;
  }
  return !LINK_ATTRIBUTES.includes(local) || value.trim().startsWith('#');
}

/**
 * Removes external references from CSS and keeps the rest. CSS without any
 * is returned as it is.
 *
 * Comments go first: `@import` is removed up to the next `;`, so one that
 * is only mentioned in a comment would take the real rules after it. A
 * space is left behind, because a comment separates words in CSS.
 *
 * Simple patterns can be tricked: `u\72l(…)` is also `url(…)`, and a quote
 * in the wrong place can hide a second `url(`. So the result is checked
 * once more, and if anything external is still there, the whole value is
 * dropped. Ordinary files never get that far.
 */
function cleanCss(css: string): string {
  if (isSafeCss(css)) {
    return css;
  }
  const cleaned = css
    .replace(CSS_COMMENT, ' ')
    .replace(CSS_URL, (match, hash: string) => (hash ? match : 'none'))
    .replace(CSS_IMPORT, '');
  return isSafeCss(cleaned) ? cleaned : '';
}

/** Looks at the CSS with the escapes decoded, as the renderer does. */
function isSafeCss(css: string): boolean {
  return !CSS_EXTERNAL.test(decodeCssEscapes(css));
}

function decodeCssEscapes(css: string): string {
  return css.replace(CSS_ESCAPE, (_, hex?: string, char?: string) => {
    if (hex === undefined) {
      return char ?? '';
    }
    const codePoint = parseInt(hex, 16);
    return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '';
  });
}

function elementName(node: XmlNode): string {
  return Object.keys(node).find((key) => key !== ATTRIBUTES_KEY) ?? '';
}

/** `svg:Script` → `script`. */
function localName(name: string): string {
  return name.slice(name.lastIndexOf(':') + 1).toLowerCase();
}
