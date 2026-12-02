import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';

import {
  IsDisplayName,
  isValidDisplayName,
  IsUserEmail,
  normalizeDisplayName,
  normalizeEmail,
} from './user-fields';

describe('normalizeEmail', () => {
  it('trims and lowercases, keeping the +tag', () => {
    expect(normalizeEmail('  User+Tag@Example.COM ')).toBe(
      'user+tag@example.com',
    );
  });

  it('keeps dots in the local part', () => {
    expect(normalizeEmail('first.last@example.com')).toBe(
      'first.last@example.com',
    );
  });

  it.each([null, undefined, 42])('leaves %p for the validators', (value) => {
    expect(normalizeEmail(value)).toBe(value);
  });
});

describe('normalizeDisplayName', () => {
  it('trims ASCII and Unicode whitespace at the edges', () => {
    expect(normalizeDisplayName('　  Ann  \n')).toBe('Ann');
  });

  it('trims U+0085, which String.prototype.trim keeps', () => {
    expect(normalizeDisplayName('\u0085Ann\u0085')).toBe('Ann');
  });

  it('keeps inner spaces, case and script', () => {
    expect(normalizeDisplayName(' Анна  Smith ')).toBe('Анна  Smith');
  });

  it('applies NFC: combining sequences become precomposed', () => {
    const decomposed = 'José'; // e + COMBINING ACUTE ACCENT
    expect(normalizeDisplayName(decomposed)).toBe('José');
  });

  it.each([null, undefined, 42])('leaves %p as it is', (value) => {
    expect(normalizeDisplayName(value)).toBe(value);
  });
});

describe('isValidDisplayName', () => {
  it.each([
    ['one character', 'A'],
    ['80 characters', 'a'.repeat(80)],
    ['80 emoji (80 code points, 160 UTF-16 units)', '😀'.repeat(80)],
    ['inner spaces', 'Ann Lee'],
  ])('accepts %s', (_name, value) => {
    expect(isValidDisplayName(value)).toBe(true);
  });

  it.each([
    ['an empty string', ''],
    ['81 characters', 'a'.repeat(81)],
    ['U+0000', 'a\u0000b'],
    ['U+0007 (bell)', 'a\u0007b'],
    ['a newline inside', 'a\nb'],
    ['U+001F', 'a\u001fb'],
    ['U+007F (delete)', 'a\u007fb'],
    ['U+009F', 'a\u009fb'],
    ['null', null],
    ['a number', 42],
  ])('rejects %s', (_name, value) => {
    expect(isValidDisplayName(value)).toBe(false);
  });
});

describe('field decorators', () => {
  class Body {
    @IsUserEmail()
    email: string;

    @IsDisplayName()
    displayName: string;
  }

  const toBody = (plain: object) => plainToInstance(Body, plain);

  it('normalizes both fields before validating', async () => {
    const body = toBody({
      email: ' A+x@Example.com ',
      displayName: '  José ',
    });

    expect(body.email).toBe('a+x@example.com');
    expect(body.displayName).toBe('José');
    expect(await validate(body)).toHaveLength(0);
  });

  it('counts the length after trimming: 80 characters plus spaces pass', async () => {
    const body = toBody({
      email: 'a@example.com',
      displayName: `  ${'a'.repeat(80)}  `,
    });

    expect(await validate(body)).toHaveLength(0);
  });

  it.each([
    ['only whitespace', '   　 '],
    ['81 characters', 'a'.repeat(81)],
    ['a control character', 'a\tb'],
  ])('rejects a display name with %s', async (_name, displayName) => {
    const errors = await validate(
      toBody({ email: 'a@example.com', displayName }),
    );

    expect(errors.map((e) => e.property)).toEqual(['displayName']);
  });

  it.each([
    ['not an email', 'not-an-email'],
    ['over 254 characters', `${'a'.repeat(64)}@${'b'.repeat(190)}.com`],
  ])('rejects an email that is %s', async (_name, email) => {
    const errors = await validate(toBody({ email, displayName: 'Ann' }));

    expect(errors.map((e) => e.property)).toEqual(['email']);
  });
});
