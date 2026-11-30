import { BadRequestException } from '@nestjs/common';

import { ErrorCode } from '@/core/http/api-error';
import { ParseUserIdPipe } from './parse-user-id.pipe';

describe('ParseUserIdPipe', () => {
  const pipe = new ParseUserIdPipe();

  it.each([
    ['a UUID', '0b6f3c1e-7d2a-4c5b-9e8f-1a2b3c4d5e6f'],
    ['a short id', 'abc'],
    ['letters, digits, _ and -', 'User_01-x'],
    ['one character', 'a'],
    ['128 characters', 'a'.repeat(128)],
  ])('accepts %s and returns it unchanged', (_name, value) => {
    expect(pipe.transform(value)).toBe(value);
  });

  it('does not trim or change the case', () => {
    expect(pipe.transform('ABC-def')).toBe('ABC-def');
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
  ])('rejects %s with 400 bad_request', (_name, value) => {
    expect(() => pipe.transform(value)).toThrow(BadRequestException);
  });

  it.each([[undefined], [null], [123], [['abc']]])(
    'rejects a non-string value %p',
    (value) => {
      expect(() => pipe.transform(value)).toThrow(BadRequestException);
    },
  );

  it('uses the bad_request code and does not echo the value', () => {
    try {
      pipe.transform('<script>');
      fail('expected a BadRequestException');
    } catch (error) {
      const response = (error as BadRequestException).getResponse();

      expect(response).toEqual({
        code: ErrorCode.BAD_REQUEST,
        message: 'Invalid user id',
      });
      expect(JSON.stringify(response)).not.toContain('<script>');
    }
  });
});
