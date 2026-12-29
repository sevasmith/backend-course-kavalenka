import { TextFormatError } from './text-format-error';

/**
 * UTF-8 for every text format (2.1 "Encoding and Constraints"): the input
 * and the result use UTF-8, a BOM is allowed only at the beginning, and an
 * invalid encoding is a 400.
 *
 * The CSV reader streams (`decodeUtf8`); JSON, XML and YAML need the whole
 * text (`readUtf8Text`, Note 1). Both go through the same strict decoder,
 * so the rules are checked in one place.
 *
 * Imports stay relative and side-effect free: this runs in a worker process.
 */

/** U+FEFF: a byte order mark at the start, nothing valid elsewhere. */
const BOM = '﻿';

/**
 * A lone surrogate: half of a UTF-16 pair. A JS string can hold one (e.g.
 * JSON `"\ud800"`), but UTF-8 can't encode it. With the `u` flag a valid
 * pair is one code point, so only a lone half matches.
 */
const LONE_SURROGATE = /\p{Cs}/u;

const INVALID_ENCODING = 'The file is not valid UTF-8';

/**
 * Decodes a byte stream as strict UTF-8, chunk by chunk.
 *
 * - `fatal: true` makes invalid bytes an error instead of silently
 *   replacing them with U+FFFD, which would corrupt the data (→ 400).
 * - `stream: true` keeps the bytes of a character split between two chunks
 *   until the next chunk completes it.
 * - `ignoreBOM: true` keeps a leading BOM in the text, so we can remove it
 *   ourselves and reject one anywhere else with the same check.
 */
export async function* decodeUtf8(
  input: AsyncIterable<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  let atStart = true;

  const checked = (text: string): string => {
    if (atStart && text.length > 0) {
      atStart = false;
      if (text.startsWith(BOM)) {
        text = text.slice(BOM.length);
      }
    }
    if (text.includes(BOM)) {
      throw new TextFormatError('A BOM is allowed only at the beginning');
    }
    return text;
  };

  for await (const chunk of input) {
    const text = checked(decode(decoder, chunk));
    if (text.length > 0) {
      yield text;
    }
  }
  // Flush: fails if the file ends in the middle of a character.
  const rest = checked(decode(decoder));
  if (rest.length > 0) {
    yield rest;
  }
}

/**
 * One `decode` call. With `fatal: true` its only failure is invalid bytes,
 * so any error here is a 400; the decoder's message is dropped. (Matching
 * on `instanceof TypeError` is unreliable: Node's decoder may throw a
 * `TypeError` from another realm, e.g. under Jest.)
 */
function decode(decoder: TextDecoder, chunk?: Uint8Array): string {
  try {
    return chunk === undefined
      ? decoder.decode()
      : decoder.decode(chunk, { stream: true });
  } catch {
    throw new TextFormatError(INVALID_ENCODING);
  }
}

/** The whole input as one string, with the same rules as `decodeUtf8`. */
export async function readUtf8Text(
  input: AsyncIterable<Uint8Array>,
): Promise<string> {
  const parts: string[] = [];
  for await (const part of decodeUtf8(input)) {
    parts.push(part);
  }
  return parts.join('');
}

/**
 * The result as UTF-8 bytes, without a BOM. A lone surrogate can't be
 * encoded: `Buffer.from` would quietly turn it into U+FFFD, so it is a 400
 * instead of a silently changed result.
 */
export function encodeUtf8(text: string): Buffer {
  if (LONE_SURROGATE.test(text)) {
    throw new TextFormatError('The data contains an invalid character');
  }
  return Buffer.from(text, 'utf8');
}
