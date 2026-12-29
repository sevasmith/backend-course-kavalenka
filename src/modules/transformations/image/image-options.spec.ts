import { HttpException } from '@nestjs/common';

import {
  type ImageParams,
  type ImageTargetFormat,
  parseImageOptions,
} from './image-options';
import type { ImageSourceFormat } from './image-source-format';

type Direction = [ImageSourceFormat, ImageTargetFormat];

describe('parseImageOptions', () => {
  const JPEG_DEFAULTS = { quality: 85, background: '#ffffff' };

  /** The status, `code` and message the options are refused with. */
  const failure = (raw: string, [source, target]: Direction) => {
    try {
      parseImageOptions(raw, source, target);
    } catch (error) {
      if (!(error instanceof HttpException)) {
        throw error;
      }
      const { code } = error.getResponse() as { code: string };
      return { status: error.getStatus(), code, message: error.message };
    }
    throw new Error('parseImageOptions did not throw');
  };

  const BAD_REQUEST = { status: 400, code: 'bad_request' };

  describe('defaults', () => {
    const cases: [...Direction, ImageParams][] = [
      ['png', 'jpeg', JPEG_DEFAULTS],
      ['jpeg', 'png', {}],
      ['svg', 'png', {}],
      ['svg', 'jpeg', JPEG_DEFAULTS],
    ];

    it.each(cases)('%s → %s without options', (source, target, expected) => {
      expect(parseImageOptions(undefined, source, target)).toStrictEqual(
        expected,
      );
      expect(parseImageOptions('{}', source, target)).toStrictEqual(expected);
    });

    it('fills in only the JPEG option that is missing', () => {
      expect(parseImageOptions('{"quality":40}', 'png', 'jpeg')).toStrictEqual({
        quality: 40,
        background: '#ffffff',
      });
    });

    it('leaves a missing side of an SVG out', () => {
      expect(parseImageOptions('{"width":300}', 'svg', 'png')).toStrictEqual({
        width: 300,
      });
    });
  });

  it('accepts all four options for svg → jpeg', () => {
    const options = {
      quality: 1,
      background: '#00FFaa',
      width: 1,
      height: 4096,
    };
    expect(
      parseImageOptions(JSON.stringify(options), 'svg', 'jpeg'),
    ).toStrictEqual(options);
  });

  it.each([
    ['an empty string', ''],
    ['broken JSON', '{"quality":'],
    ['null', 'null'],
    ['an array', '[]'],
    ['a number', '85'],
    ['a repeated key', '{"quality":10,"quality":90}'],
    ['an unknown field', '{"rotate":90}'],
    ['a __proto__ field', '{"__proto__":{"quality":10}}'],
  ])('refuses %s', (_name, raw) => {
    expect(failure(raw, ['png', 'jpeg'])).toMatchObject(BAD_REQUEST);
  });

  describe('options that do not apply to the direction', () => {
    const cases: [string, ...Direction][] = [
      ['{"width":10}', 'png', 'jpeg'],
      ['{"height":10}', 'png', 'jpeg'],
      ['{"quality":85}', 'svg', 'png'],
      ['{"background":"#ffffff"}', 'svg', 'png'],
      ['{"quality":85}', 'jpeg', 'png'],
      ['{"width":10}', 'jpeg', 'png'],
    ];

    it.each(cases)('refuses %s for %s → %s', (raw, source, target) => {
      expect(failure(raw, [source, target])).toMatchObject(BAD_REQUEST);
    });
  });

  it.each([
    ['quality', 0],
    ['quality', 101],
    ['quality', 85.5],
    ['quality', '85'],
    ['quality', null],
    ['width', 0],
    ['width', 4097],
    ['width', '100'],
    ['height', -1],
    ['height', 4097],
    ['height', true],
    ['background', 'red'],
    ['background', '#fff'],
    ['background', '#ffffff80'],
    ['background', '#gggggg'],
    ['background', '#ffffff\n'],
    ['background', 0xffffff],
    ['background', null],
  ])('refuses %s = %j', (name, value) => {
    const result = failure(JSON.stringify({ [name]: value }), ['svg', 'jpeg']);
    expect(result).toMatchObject(BAD_REQUEST);
    expect(result.message).toContain(name);
  });

  it("never repeats the client's text in the message", () => {
    for (const raw of ['{"secret-name":1}', 'secret-name']) {
      expect(failure(raw, ['png', 'jpeg']).message).not.toContain('secret');
    }
  });
});
