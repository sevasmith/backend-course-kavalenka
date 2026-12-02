/**
 * Whether any object in a **valid** JSON text has the same key twice, e.g.
 * `{"displayName":"a","displayName":"b"}`.
 *
 * `JSON.parse` silently keeps the last value, so after parsing the repeat is
 * gone; this works on the raw text (`request.rawBody`). Two parts of a system
 * that read the same body differently (a proxy keeps the first value, the
 * app the last) is a known way to smuggle a value past a check, so routes
 * with a strict body reject it (theory 1.5).
 *
 * Only meaningful for a body that was parsed as JSON: it doesn't check the
 * syntax. On other text it still returns (never hangs), but the answer means
 * nothing, so callers must check the content type first.
 *
 * Walks the text once and keeps a stack: a set of seen keys for each open
 * object, `null` for each open array. Keys are decoded before comparing, so
 * `"a"` and `"\u0061"` count as the same key.
 */
export function containsRepeatedKey(text: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];

    if (char === '"') {
      const end = endOfString(text, i);
      if (end >= text.length) {
        // An unclosed string: not JSON, nothing more to compare.
        return false;
      }
      const keys = stack[stack.length - 1];
      if (keys && expectKey) {
        const key = decodeKey(text.slice(i, end + 1));
        if (key === null) {
          return false;
        }
        if (keys.has(key)) {
          return true;
        }
        keys.add(key);
        expectKey = false;
      }
      i = end;
    } else if (char === '{') {
      stack.push(new Set());
      expectKey = true;
    } else if (char === '[') {
      stack.push(null);
    } else if (char === '}' || char === ']') {
      stack.pop();
    } else if (char === ',') {
      // After a comma inside an object the next string is a key.
      expectKey = stack[stack.length - 1] instanceof Set;
    }
  }

  return false;
}

/** A quoted JSON key decoded, or `null` if it is not a valid JSON string. */
function decodeKey(quoted: string): string | null {
  try {
    return JSON.parse(quoted) as string;
  } catch {
    return null;
  }
}

/**
 * Index of the closing quote of the string that starts at `start`, or the
 * end of the text if there is none. The bound matters: on text that is not
 * valid JSON (an unclosed `"`), an unbounded loop would never end and
 * freeze the whole process.
 */
function endOfString(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length && text[i] !== '"') {
    // Skip the escaped character, so `\"` doesn't end the string.
    i += text[i] === '\\' ? 2 : 1;
  }
  return i;
}
