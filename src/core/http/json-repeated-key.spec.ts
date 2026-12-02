import { containsRepeatedKey } from './json-repeated-key';

describe('containsRepeatedKey', () => {
  it.each([
    ['an empty object', '{}'],
    ['different keys', '{"a":1,"b":2}'],
    ['the same key in two sibling objects', '[{"a":1},{"a":2}]'],
    ['the same key in a parent and a child', '{"a":{"a":1}}'],
    ['a value equal to a key', '{"a":"a","b":"a"}'],
    ['strings in an array', '{"a":["a","a"]}'],
    ['an escaped quote in a key', '{"a\\"":1,"a":2}'],
    ['a top-level string', '"a"'],
    ['whitespace around tokens', ' { "a" : 1 , "b" : 2 } '],
  ])('is false for %s', (_name, text) => {
    expect(containsRepeatedKey(text)).toBe(false);
  });

  it.each([
    ['a top-level repeat', '{"a":1,"a":2}'],
    ['a repeat after a nested object', '{"a":{"x":1},"b":2,"a":3}'],
    ['a repeat in a nested object', '{"a":{"x":1,"x":2}}'],
    ['a repeat inside an array', '[1,{"x":1,"x":2}]'],
    ['an escaped form of the same key', '{"a":1,"\\u0061":2}'],
    ['whitespace around tokens', '{ "a" : 1 , "a" : 2 }'],
  ])('is true for %s', (_name, text) => {
    expect(containsRepeatedKey(text)).toBe(true);
  });

  // Not JSON at all: the answer means nothing, but the call must return.
  // An unbounded loop here once froze the whole process (review of 1.5).
  it.each([
    ['an unclosed quote (form body)', 'displayName="Ann'],
    ['a lone quote', '"'],
    ['a trailing backslash in a string', '{"a\\'],
  ])('returns instead of hanging on %s', (_name, text) => {
    expect(typeof containsRepeatedKey(text)).toBe('boolean');
  });
});
