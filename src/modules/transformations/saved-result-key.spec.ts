import {
  generateSavedResultKey,
  isSavedResultKey,
  SAVED_RESULT_KEY_PREFIX,
} from './saved-result-key';

describe('saved result key', () => {
  describe('generateSavedResultKey', () => {
    it('is the prefix and 128 random bits as hex, nothing else', () => {
      expect(generateSavedResultKey()).toMatch(
        /^transformations\/[0-9a-f]{32}$/,
      );
    });

    it('never uses the avatar prefix', () => {
      expect(SAVED_RESULT_KEY_PREFIX).toBe('transformations/');
      expect(generateSavedResultKey().startsWith('avatars/')).toBe(false);
    });

    it('is different every time', () => {
      const keys = new Set(
        Array.from({ length: 1000 }, () => generateSavedResultKey()),
      );

      expect(keys.size).toBe(1000);
    });
  });

  describe('isSavedResultKey', () => {
    it('accepts a generated key', () => {
      expect(isSavedResultKey(generateSavedResultKey())).toBe(true);
    });

    it.each([
      ['an empty string', ''],
      ['no prefix', '0123456789abcdef0123456789abcdef'],
      ['an avatar key', 'avatars/0123456789abcdef0123456789abcdef.webp'],
      ['an extension', 'transformations/0123456789abcdef0123456789abcdef.json'],
      ['upper case', 'transformations/0123456789ABCDEF0123456789ABCDEF'],
      ['too short', 'transformations/0123456789abcdef'],
      ['a parent path', 'transformations/../0123456789abcdef0123456789abcdef'],
      ['a nested folder', 'transformations/a/0123456789abcdef0123456789abcdef'],
      [
        'a trailing newline',
        'transformations/0123456789abcdef0123456789abcdef\n',
      ],
    ])('refuses %s', (_, key) => {
      expect(isSavedResultKey(key)).toBe(false);
    });
  });
});
