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

  it.each([
    ['U+00A0 (no-break space)', '\u00a0Ann\u00a0'],
    ['U+3000 (ideographic space)', '\u3000Ann\u3000'],
    ['U+2003 (em space) and U+2028 (line separator)', '\u2003Ann\u2028'],
  ])('trims %s at the edges', (_name, value) => {
    expect(normalizeDisplayName(value)).toBe('Ann');
  });

  it('keeps Unicode whitespace inside the name', () => {
    expect(normalizeDisplayName('Ann\u00a0Lee')).toBe('Ann\u00a0Lee');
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
    ['80 flag emoji parts (surrogate pairs)', '🇺'.repeat(80)],
    ['U+00A0 inside (whitespace, not a control character)', 'a\u00a0b'],
    ['U+00A1, the first character after the C1 range', 'a\u00a1b'],
    ['U+007E, the last character before U+007F', 'a~b'],
  ])('accepts %s', (_name, value) => {
    expect(isValidDisplayName(value)).toBe(true);
  });

  it.each([
    ['an empty string', ''],
    ['81 characters', 'a'.repeat(81)],
    ['81 emoji (81 code points)', '😀'.repeat(81)],
    ['U+0000', 'a\u0000b'],
    ['U+0007 (bell)', 'a\u0007b'],
    ['a newline inside', 'a\nb'],
    ['U+001F', 'a\u001fb'],
    ['U+007F (delete)', 'a\u007fb'],
    ['U+0080', 'a\u0080b'],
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

  it('counts the length after NFC: 80 decomposed é pass as 80 characters', async () => {
    // 'e' + U+0301 is 2 code points before NFC and 1 after.
    const body = toBody({
      email: 'a@example.com',
      displayName: 'e\u0301'.repeat(80),
    });

    expect(body.displayName).toBe('\u00e9'.repeat(80));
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

  // 64 + 1 + 189 = 254 characters (d-label 57), every label within the 63-character limit.
  const emailOfLength = (length: number) =>
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(length - 197)}.com`;

  it('accepts an email of exactly 254 characters', async () => {
    const email = emailOfLength(254);
    expect(email).toHaveLength(254);

    expect(await validate(toBody({ email, displayName: 'Ann' }))).toHaveLength(
      0,
    );
  });

  it('keeps the +tag through the decorator', async () => {
    const body = toBody({ email: 'ann+news@example.com', displayName: 'Ann' });

    expect(body.email).toBe('ann+news@example.com');
    expect(await validate(body)).toHaveLength(0);
  });

  it.each([
    ['not an email', 'not-an-email'],
    ['255 characters', emailOfLength(255)],
    ['over 254 characters', `${'a'.repeat(64)}@${'b'.repeat(190)}.com`],
  ])('rejects an email that is %s', async (_name, email) => {
    const errors = await validate(toBody({ email, displayName: 'Ann' }));

    expect(errors.map((e) => e.property)).toEqual(['email']);
  });
});
