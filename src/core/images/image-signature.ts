/** The raster formats `detectSignature` knows. */
export type ImageSignature = 'jpeg' | 'png' | 'webp';

export const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF = Buffer.from('RIFF', 'ascii');
const WEBP = Buffer.from('WEBP', 'ascii');

/** The longest signature (WebP) ends here, so this many bytes are enough. */
export const IMAGE_SIGNATURE_BYTES = 12;

/**
 * The format the first bytes say (the "signature"), or `null` for anything
 * else. The file name and `Content-Type` are the client's claims; these
 * bytes are what a decoder will actually see.
 *
 * Shared by the profile photo (1.5) and image transformation (2.2). Each
 * caller decides which formats it allows. SVG is not here: it is text and
 * has no signature.
 */
export function detectSignature(data: Buffer): ImageSignature | null {
  if (startsWith(data, PNG_SIGNATURE, 0)) {
    return 'png';
  }
  if (startsWith(data, JPEG_SIGNATURE, 0)) {
    return 'jpeg';
  }
  if (startsWith(data, RIFF, 0) && startsWith(data, WEBP, 8)) {
    return 'webp';
  }
  return null;
}

function startsWith(data: Buffer, prefix: Buffer, offset: number): boolean {
  return (
    data.length >= offset + prefix.length &&
    data.subarray(offset, offset + prefix.length).equals(prefix)
  );
}
