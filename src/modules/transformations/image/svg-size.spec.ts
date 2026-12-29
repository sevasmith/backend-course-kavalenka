import { ImageFormatError } from './image-format-error';
import type { SvgSizeParams } from './image-options';
import type { Attributes } from './svg-safety';
import { layoutSvg } from './svg-size';

describe('layoutSvg', () => {
  const size = (root: Attributes, wanted: SvgSizeParams = {}) => {
    const { width, height } = layoutSvg(root, wanted);
    return [width, height];
  };

  describe('the size the client asked for', () => {
    const root = { width: '200', height: '100' };

    it('uses both sides as they are', () => {
      expect(size(root, { width: 30, height: 70 })).toEqual([30, 70]);
    });

    it('keeps the aspect ratio when only one side is given', () => {
      expect(size(root, { width: 50 })).toEqual([50, 25]);
      expect(size(root, { height: 50 })).toEqual([100, 50]);
    });

    it('takes the ratio from the viewBox when there is no size', () => {
      expect(size({ viewBox: '0 0 30 10' }, { width: 60 })).toEqual([60, 20]);
    });

    it('uses a square when the SVG has no size at all', () => {
      expect(size({}, { width: 60 })).toEqual([60, 60]);
    });

    it('rounds to whole px and never to 0', () => {
      expect(size({ width: '3', height: '1' }, { width: 100 })).toEqual([
        100, 33,
      ]);
      expect(size({ width: '1000', height: '1' }, { width: 10 })).toEqual([
        10, 1,
      ]);
    });
  });

  describe('the size of the SVG itself', () => {
    it.each<[string, Attributes, [number, number]]>([
      ['width and height', { width: '30', height: '20' }, [30, 20]],
      [
        'width and height win over the viewBox',
        { width: '30', height: '20', viewBox: '0 0 5 5' },
        [30, 20],
      ],
      ['only a viewBox', { viewBox: '-5 -5 40 20' }, [40, 20]],
      ['a viewBox with commas', { viewBox: ' 0,0, 40 ,20 ' }, [40, 20]],
      ['width + viewBox', { width: '80', viewBox: '0 0 40 20' }, [80, 40]],
      ['height + viewBox', { height: '80', viewBox: '0 0 40 20' }, [160, 80]],
      ['nothing', {}, [1024, 1024]],
      ['only width', { width: '30' }, [30, 1024]],
      ['only height', { height: '30' }, [1024, 30]],
      [
        'percents and em have no fixed size',
        { width: '100%', height: '1em', viewBox: '0 0 24 12' },
        [24, 12],
      ],
      ['a fraction', { width: '20.5', height: '.6' }, [21, 1]],
      ['a style', { style: 'width:60px;height:30px' }, [60, 30]],
      [
        'a style wins over the attributes, as in CSS',
        { width: '9', height: '9', style: ' fill:red; WIDTH : 60px ' },
        [60, 9],
      ],
      [
        'the last of two declarations',
        { style: 'width:5px;width:1in !important;height:30px' },
        [96, 30],
      ],
      [
        'a style without a fixed size leaves the attributes',
        { width: '9', height: '8', style: 'width:100%;height:auto' },
        [9, 8],
      ],
      [
        'other properties with a similar name',
        { width: '9', height: '8', style: 'stroke-width:5px;max-height:5px' },
        [9, 8],
      ],
    ])('%s', (_, root, expected) => {
      expect(size(root)).toEqual(expected);
    });

    it.each([
      ['96', 96],
      ['96px', 96],
      ['1in', 96],
      ['2.54cm', 96],
      ['25.4mm', 96],
      ['101.6Q', 96],
      ['72pt', 96],
      ['6pc', 96],
      [' +9.6e1PX ', 96],
    ])('converts %j to px', (width, expected) => {
      expect(size({ width, height: '1' })).toEqual([expected, 1]);
    });

    it.each(['', '0', '-5', 'auto', '5 px', '5constructor', '1e999', 'NaN'])(
      'ignores an unusable length %j',
      (width) => {
        expect(size({ width, viewBox: '0 0 7 9' })).toEqual([7, 9]);
      },
    );

    it.each(['', '0 0 10', '0 0 0 10', '0 0 10 -1', 'a b c d', '0 0 1e999 1'])(
      'ignores an unusable viewBox %j',
      (viewBox) => {
        expect(size({ viewBox })).toEqual([1024, 1024]);
      },
    );
  });

  describe('the viewBox', () => {
    it('is kept when the SVG has one', () => {
      expect(
        layoutSvg({ width: '9', height: '9', viewBox: '1 2 3 4' }, {}).viewBox,
      ).toBe('1 2 3 4');
    });

    it('is made from the own size, so the shapes grow with the picture', () => {
      const root = { width: '30', height: '20' };
      expect(layoutSvg(root, { width: 300 }).viewBox).toBe('0 0 30 20');
      expect(layoutSvg({ viewBox: 'x' }, {}).viewBox).toBe('0 0 1024 1024');
    });
  });

  describe('the limits', () => {
    it('allows exactly 4096 × 4096', () => {
      expect(size({ width: '4096', height: '4096' })).toEqual([4096, 4096]);
    });

    it('allows a huge SVG that is drawn small', () => {
      expect(
        size({ width: '100000', height: '50000' }, { width: 100 }),
      ).toEqual([100, 50]);
    });

    it.each<[string, Attributes, SvgSizeParams]>([
      ['its own width', { width: '4097', height: '1' }, {}],
      ['its own height', { width: '1', height: '4097' }, {}],
      [
        'the side that follows from an allowed one',
        { width: '10', height: '20' },
        { width: 4096 },
      ],
      ['an endless side', { viewBox: '0 0 1e-300 1e300' }, { width: 10 }],
    ])('refuses %s', (_, root, wanted) => {
      expect(() => layoutSvg(root, wanted)).toThrow(ImageFormatError);
    });
  });
});
