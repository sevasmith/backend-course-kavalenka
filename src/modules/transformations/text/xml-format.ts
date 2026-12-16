import {
  XMLBuilder,
  XMLParser,
  XMLValidator,
  type X2jOptions,
} from 'fast-xml-parser';

import type { JsonValue } from './json-format';
import { TextFormatError } from './text-format-error';
import { rangeErrorToFormatError } from './text-size';
import { readUtf8Text } from './utf8-text';

/**
 * XML reader and writer (2.1 "XML", plan task 6).
 *
 * Security (anti-XXE, task.md §"XXE"): no DTD, no external entities, no
 * network. `fast-xml-parser` never makes requests and refuses
 * `<!ENTITY … SYSTEM>`; on top of that the parser gets our own entity
 * decoder (`createEntityDecoder`), which:
 * - fails on any `<!DOCTYPE …>`: the parser hands every DTD to it, so no DTD
 *   (and no entity declared in one) is ever accepted;
 * - decodes only the five predefined entities (`&amp;` …) and character
 *   references (`&#65;`); any other `&name;` is an error.
 * (`processEntities: false` would also stop DTD entities, but it leaves
 * `&amp;` undecoded, which corrupts ordinary text.)
 *
 * The data convention (§1.3.2), used both ways:
 * - the document is `{ rootName: value }`;
 * - an attribute is a key `@name`, the element's text is `#text`;
 * - an element with only text is a string, an empty one is `""`;
 * - a repeated element becomes an array; a single one stays a value, not a
 *   one-item array. This keeps ordinary XML readable as JSON, at a cost: a
 *   list with one item looks like a single value. Where the shape matters
 *   (`rows/row` for CSV), task 7 normalizes it.
 * - XML has no types: every value read is a string; the writer turns
 *   numbers and booleans into text and `null` into an empty element.
 * - comments, processing instructions and the order of mixed content are
 *   not kept.
 *
 * Imports stay side-effect free: this runs in a worker process.
 */

const ATTRIBUTE_PREFIX = '@';
const TEXT_KEY = '#text';

/** A plain object read from XML: attributes, `#text` and child elements. */
type XmlObject = { [key: string]: JsonValue };

/** The entities XML 1.0 defines without a DTD (§4.6). */
const PREDEFINED_ENTITIES = new Map([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
]);

/**
 * One reference: `&#x41;`, `&#65;`, `&name;`, or a bare `&` (an error).
 * The digit limits keep `parseInt` in range; a longer number falls to the
 * bare `&` branch and fails.
 */
const REFERENCE = /&(?:#x([0-9A-Fa-f]{1,6});|#([0-9]{1,7});|([^\s&;<>]+);)?/g;

/**
 * Characters XML 1.0 allows (§2.2 `Char`). A lone surrogate isn't in any
 * range, so it fails too.
 */
const INVALID_CHAR = /[^\t\n\r\x20-퟿-�\u{10000}-\u{10FFFF}]/u;

/** XML 1.0 `Name` (§2.3): what an element or attribute may be called. */
const NAME_START =
  ':A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D' +
  '\\u037F-\\u1FFF\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF' +
  '\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}';
// The combining marks (U+0300–U+036F) are allowed name characters in
// §2.3, so the lint rule against them in a character class is off here.
const NAME = new RegExp(
  // eslint-disable-next-line no-misleading-character-class
  `^[${NAME_START}][${NAME_START}\\-.0-9\\u00B7\\u0300-\\u036F\\u203F-\\u2040]*$`,
  'u',
);

const INVALID_XML = 'The XML file is invalid';

/**
 * Reads a whole XML file (Note 1: no streaming, the input limit protects
 * memory) into `{ rootName: value }`.
 *
 * Errors: invalid UTF-8, an empty file, markup that is not well-formed, a
 * DTD, an unknown entity, more than one root, or an element name the
 * parser refuses (`__proto__`, `constructor`) → `TextFormatError`
 * (`bad_request`). Library messages are dropped: they quote the file.
 */
export async function readXml(
  input: AsyncIterable<Uint8Array>,
): Promise<JsonValue> {
  const text = await readUtf8Text(input);

  // The parser alone is lenient (it reads `<a><b></a>`), so the markup is
  // checked first. This also rejects an empty file and text outside tags.
  if (XMLValidator.validate(text) !== true) {
    throw new TextFormatError(INVALID_XML);
  }

  let data: XmlObject;
  try {
    data = createParser().parse(text) as XmlObject;
  } catch (error) {
    if (error instanceof TextFormatError) {
      throw error;
    }
    throw new TextFormatError(INVALID_XML);
  }

  // Two roots read as two keys (`<a/><b/>`) or as an array (`<a/><a/>`).
  const roots = Object.values(data);
  if (roots.length !== 1 || Array.isArray(roots[0])) {
    throw new TextFormatError('The XML file must have exactly one root');
  }
  dropLayoutWhitespace(data);
  return data;
}

/**
 * Writes `{ rootName: value }` as an XML document, indented with 2 spaces,
 * with an `<?xml?>` declaration.
 *
 * Which root a JSON array or a multi-key object gets is task 7 (Note 3);
 * here the data must already have exactly one root element.
 *
 * Errors → `TextFormatError` (`bad_request`), never a silently broken
 * document: not exactly one root, a name that is not a valid XML name
 * (`"a b"`, `"1x"`), an array inside an array (no element to hold it), an
 * attribute or `#text` that is an object, a character XML can't hold
 * (e.g. U+0000), or data that is not plain JSON.
 */
export function writeXml(data: JsonValue): string {
  if (!isPlainObject(data)) {
    throw new TextFormatError('XML needs one root element');
  }
  const entries = Object.entries(data);
  if (entries.length !== 1) {
    throw new TextFormatError('XML needs one root element');
  }
  const [rootName, rootValue] = entries[0];
  if (
    rootName.startsWith(ATTRIBUTE_PREFIX) ||
    rootName === TEXT_KEY ||
    Array.isArray(rootValue)
  ) {
    throw new TextFormatError('XML needs one root element');
  }

  let body: string;
  try {
    const document = toBuilderObject({ [rootName]: rootValue });
    body = createBuilder().build(document);
  } catch (error) {
    if (error instanceof TextFormatError) {
      throw error;
    }
    // Nested too deep (a stack overflow → 400) or a result too long
    // for one string (→ 413).
    if (error instanceof RangeError) {
      throw rangeErrorToFormatError(error);
    }
    throw error;
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n${body}`;
}

function createParser(): XMLParser {
  return new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: ATTRIBUTE_PREFIX,
    textNodeName: TEXT_KEY,
    // Values stay strings: `001` must not become `1`.
    parseTagValue: false,
    parseAttributeValue: false,
    // Spaces are part of the value (` a ` stays ` a `); the line breaks
    // between child elements are removed by `dropLayoutWhitespace`.
    trimValues: false,
    ignoreDeclaration: true,
    ignorePiTags: true,
    entityDecoder: createEntityDecoder(),
  });
}

function createBuilder(): XMLBuilder {
  return new XMLBuilder({
    ignoreAttributes: false,
    attributeNamePrefix: ATTRIBUTE_PREFIX,
    textNodeName: TEXT_KEY,
    format: true,
    indentBy: '  ',
    // `""` → `<a/>`.
    suppressEmptyNode: true,
    // Escapes `& < > " '` in text and attributes.
    processEntities: true,
  });
}

/**
 * The parser calls this instead of its built-in entity handling. Fresh
 * per parse: the parser keeps it for its whole life.
 *
 * Shared with the SVG safety step (2.2, `svg-safety.ts`): SVG is XML, so
 * the same "no DTD" rule applies.
 */
export function createEntityDecoder(): NonNullable<
  X2jOptions['entityDecoder']
> {
  return {
    reset: () => undefined,
    setXmlVersion: () => undefined,
    setExternalEntities: () => undefined,
    // Called with the entities of a `<!DOCTYPE …>`, even an empty one.
    addInputEntities: () => {
      throw new TextFormatError('The XML file must not have a DTD');
    },
    decode: decodeReferences,
  };
}

/** Replaces `&amp;`, `&#65;` … in a text or attribute value. */
function decodeReferences(value: string): string {
  return value.replace(
    REFERENCE,
    (match, hex?: string, decimal?: string, name?: string) => {
      if (hex !== undefined || decimal !== undefined) {
        const codePoint =
          hex !== undefined ? parseInt(hex, 16) : parseInt(decimal!, 10);
        const char =
          codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\0';
        if (INVALID_CHAR.test(char)) {
          throw new TextFormatError(INVALID_XML);
        }
        return char;
      }
      const decoded =
        name === undefined ? undefined : PREDEFINED_ENTITIES.get(name);
      if (decoded === undefined) {
        // A bare `&` or an entity that only a DTD could declare.
        throw new TextFormatError(INVALID_XML);
      }
      return decoded;
    },
  );
}

/**
 * Removes the indentation between child elements: with `trimValues: false`
 * the parser keeps it as a whitespace-only `#text`. Text of an element
 * without children is kept as is (`<a> </a>` stays `" "`). Iterative, so
 * deep nesting can't overflow the stack.
 */
function dropLayoutWhitespace(root: XmlObject): void {
  const pending: JsonValue[] = [root];
  while (pending.length > 0) {
    const value = pending.pop() as JsonValue;
    if (Array.isArray(value)) {
      for (const item of value) {
        pending.push(item);
      }
    } else if (isPlainObject(value)) {
      const text = value[TEXT_KEY];
      const hasChildren = Object.keys(value).some(isElementKey);
      if (hasChildren && typeof text === 'string' && text.trim() === '') {
        delete value[TEXT_KEY];
      }
      for (const child of Object.values(value)) {
        pending.push(child);
      }
    }
  }
}

/**
 * Checks one element's value and turns it into what `XMLBuilder` writes
 * correctly: every leaf a valid string, `null` → `""` (the builder
 * misplaces `null` items in arrays).
 */
function toBuilderValue(value: JsonValue): string | XmlObject {
  if (isPlainObject(value)) {
    return toBuilderObject(value);
  }
  if (Array.isArray(value)) {
    throw new TextFormatError('XML can not hold an array inside an array');
  }
  return toText(value);
}

function toBuilderObject(value: XmlObject): XmlObject {
  const result: XmlObject = {};
  for (const [key, child] of Object.entries(value)) {
    let converted: JsonValue;
    if (key === TEXT_KEY) {
      converted = toText(child);
    } else if (key.startsWith(ATTRIBUTE_PREFIX)) {
      checkName(key.slice(ATTRIBUTE_PREFIX.length));
      if (child === null) {
        throw new TextFormatError('An XML attribute needs a value');
      }
      converted = toText(child);
    } else {
      checkName(key);
      converted = Array.isArray(child)
        ? child.map(toBuilderValue)
        : toBuilderValue(child);
    }
    // Not `result[key] = …`: a `__proto__` key would set the prototype.
    Object.defineProperty(result, key, {
      value: converted,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return result;
}

/** A text or attribute value: a string, a number, a boolean or `null`. */
function toText(value: JsonValue): string {
  let text: string;
  if (value === null) {
    text = '';
  } else if (typeof value === 'string') {
    text = value;
  } else if (typeof value === 'boolean') {
    text = String(value);
  } else if (typeof value === 'number' && Number.isFinite(value)) {
    text = String(value);
  } else {
    throw new TextFormatError('An XML attribute or text must be a value');
  }
  if (INVALID_CHAR.test(text)) {
    throw new TextFormatError('The data has a character XML can not hold');
  }
  return text;
}

function checkName(name: string): void {
  if (!NAME.test(name)) {
    throw new TextFormatError('The data has a key that is not an XML name');
  }
}

/** A child element, not an attribute or the text. */
function isElementKey(key: string): boolean {
  return key !== TEXT_KEY && !key.startsWith(ATTRIBUTE_PREFIX);
}

function isPlainObject(value: unknown): value is XmlObject {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
