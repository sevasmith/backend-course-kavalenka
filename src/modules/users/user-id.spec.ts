import { USER_ID_PATTERN } from './user-id';

describe('USER_ID_PATTERN', () => {
  it.each([
    ['a UUID', '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f'],
    ['a short id', 'abc'],
    ['letters, digits, _ and -', 'User_01-x'],
    ['one character', 'a'],
    ['128 characters', 'a'.repeat(128)],
  ])('accepts %s', (_name, value) => {
    expect(USER_ID_PATTERN.test(value)).toBe(true);
  });

  it.each([
    ['an empty string', ''],
    ['129 characters', 'a'.repeat(129)],
    ['a space', 'a b'],
    ['a leading space', ' abc'],
    ['a slash', 'a/b'],
    ['a dot', 'a.b'],
    ['a percent sign', 'a%20b'],
    ['a non-ASCII letter', 'ü'],
    ['a full-width digit', '１'],
    ['a control character', 'a\nb'],
    ['a trailing newline', 'abc\n'],
  ])('rejects %s', (_name, value) => {
    expect(USER_ID_PATTERN.test(value)).toBe(false);
  });
});
