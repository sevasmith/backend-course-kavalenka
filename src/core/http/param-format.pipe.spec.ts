import { BadRequestException } from '@nestjs/common';

import { ErrorCode } from './api-error';
import { ParamFormatPipe } from './param-format.pipe';

describe('ParamFormatPipe', () => {
  const pipe = new ParamFormatPipe(/^[a-z]+$/);
  const metadata = { type: 'param', data: 'itemId' } as const;

  it('returns a value that matches, unchanged', () => {
    expect(pipe.transform('abc', metadata)).toBe('abc');
  });

  it.each([['<script>'], [''], [undefined], [['abc']]])(
    'rejects %j with 400 bad_request that names the parameter only',
    (value) => {
      let error: unknown;
      try {
        pipe.transform(value, metadata);
      } catch (e) {
        error = e;
      }

      expect(error).toBeInstanceOf(BadRequestException);
      expect((error as BadRequestException).getResponse()).toEqual(
        expect.objectContaining({
          code: ErrorCode.BAD_REQUEST,
          message: 'Invalid itemId',
        }),
      );
    },
  );
});
