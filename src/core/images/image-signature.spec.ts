import sharp from 'sharp';

import { detectSignature, IMAGE_SIGNATURE_BYTES } from './image-signature';

describe('detectSignature', () => {
  it.each(['jpeg', 'png', 'webp'] as const)(
    'recognizes a %s by its first bytes',
    async (format) => {
      const data = await sharp({
        create: { width: 2, height: 2, channels: 3, background: '#3366cc' },
      })
        .toFormat(format)
        .toBuffer();
      expect(detectSignature(data.subarray(0, IMAGE_SIGNATURE_BYTES))).toBe(
        format,
      );
    },
  );

  it('needs the WEBP marker after RIFF (a WAV file is also RIFF)', () => {
    const wav = Buffer.from('RIFF\0\0\0\0WAVEfmt ', 'ascii');
    expect(detectSignature(wav)).toBeNull();
  });

  it.each([
    ['nothing', ''],
    ['a part of the PNG signature', '\x89PNG'],
    ['text', '<svg xmlns="http://www.w3.org/2000/svg"/>'],
  ])('returns null for %s', (_name, content) => {
    expect(detectSignature(Buffer.from(content, 'latin1'))).toBeNull();
  });
});
