import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  Injectable,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import sharp from 'sharp';

import {
  NormalizedPhoto,
  PHOTO_KEY_PREFIX,
  PHOTO_KEY_RANDOM_BYTES,
  PHOTO_MAX_OUTPUT_BYTES,
  PHOTO_MAX_SIDE,
  PHOTO_MIME_TYPES,
  PHOTO_MIN_SIDE,
  PHOTO_OUTPUT_SIDE,
  PHOTO_WEBP_QUALITY,
  PhotoFormat,
} from './photo-pipeline.types';

const PNG_SIGNATURE = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
]);
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const RIFF = Buffer.from('RIFF', 'ascii');
const WEBP = Buffer.from('WEBP', 'ascii');

/**
 * Turns uploaded bytes into one safe WebP (1.5, "Validating and Normalizing
 * the Photo"). Pure: no HTTP, no database, no storage. The upload route
 * (task 13) reads the multipart file, calls `normalize()` and writes the
 * result.
 *
 * The client's `Content-Type`, the first bytes of the file (the signature)
 * and the decoder must all agree on the format. Checking only the MIME or
 * the extension would let an SVG or a GIF in under an image name.
 *
 * Errors: 415 when the format is not JPEG/PNG/WebP or the three checks
 * disagree; 400 when the bytes are corrupted, animated, the wrong size, or
 * the WebP can't fit 2 MiB. Messages never contain the bytes or a file name.
 *
 * The 5 MiB input limit is not here: the multipart reader stops earlier
 * (413) so a huge body is never held in memory.
 */
@Injectable()
export class PhotoPipelineService {
  async normalize(
    data: Buffer,
    declaredMime: string,
  ): Promise<NormalizedPhoto> {
    const declared = PHOTO_MIME_TYPES[normalizeMime(declaredMime)];
    if (!declared) {
      throw unsupported();
    }

    const signature = detectSignature(data);
    if (signature !== declared) {
      // An unknown container (GIF, SVG, AVIF, random bytes) or a file whose
      // bytes don't match the declared type, e.g. a PNG sent as image/jpeg.
      throw unsupported();
    }

    if (signature === 'png' && isAnimatedPng(data)) {
      // libvips reads an APNG as its first frame, so `pages` can't see it.
      throw animated();
    }

    const metadata = await readMetadata(data);
    if (metadata.format !== signature) {
      throw unsupported();
    }
    if ((metadata.pages ?? 1) > 1) {
      throw animated();
    }

    const { width, height } = metadata;
    if (
      !width ||
      !height ||
      Math.min(width, height) < PHOTO_MIN_SIDE ||
      Math.max(width, height) > PHOTO_MAX_SIDE
    ) {
      throw new BadRequestException(
        `Image must be from ${PHOTO_MIN_SIDE}×${PHOTO_MIN_SIDE} to ${PHOTO_MAX_SIDE}×${PHOTO_MAX_SIDE} pixels`,
      );
    }

    const webp = await encodeWebp(data);
    if (webp.length > PHOTO_MAX_OUTPUT_BYTES) {
      throw new BadRequestException('Image is too large after conversion');
    }

    return { key: generatePhotoKey(), data: webp };
  }
}

/** `Image/JPEG; foo=bar` → `image/jpeg`. */
function normalizeMime(mime: string): string {
  return mime.split(';')[0].trim().toLowerCase();
}

/** The format the first bytes say, or `null` for anything else. */
export function detectSignature(data: Buffer): PhotoFormat | null {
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

/**
 * An APNG has an `acTL` chunk before the first `IDAT`. Walks the chunks:
 * 4 bytes length, 4 bytes type, the data, 4 bytes CRC.
 */
export function isAnimatedPng(data: Buffer): boolean {
  let offset = PNG_SIGNATURE.length;
  while (offset + 8 <= data.length) {
    const length = data.readUInt32BE(offset);
    const type = data.toString('ascii', offset + 4, offset + 8);
    if (type === 'acTL') {
      return true;
    }
    if (type === 'IDAT' || type === 'IEND') {
      return false;
    }
    offset += 12 + length;
  }
  return false;
}

/**
 * Header only, no full decode yet. `limitInputPixels` refuses a
 * "decompression bomb" (a tiny file that declares a huge image) before any
 * pixels are allocated. `pages` still counts every frame of a WebP.
 */
async function readMetadata(data: Buffer): Promise<sharp.Metadata> {
  try {
    return await sharp(data, decoderOptions()).metadata();
  } catch {
    throw corrupted();
  }
}

/**
 * The full decode and re-encode. `autoOrient()` applies the EXIF rotation to
 * the pixels; `fit: 'inside'` + `withoutEnlargement` keeps the aspect ratio
 * and never upscales. sharp drops EXIF, ICC, XMP and comments unless asked
 * to keep them (`keepMetadata()`), and converts to sRGB.
 */
async function encodeWebp(data: Buffer): Promise<Buffer> {
  try {
    return await sharp(data, decoderOptions())
      .autoOrient()
      .resize(PHOTO_OUTPUT_SIDE, PHOTO_OUTPUT_SIDE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: PHOTO_WEBP_QUALITY })
      .toBuffer();
  } catch {
    // A truncated or broken body is only found when the pixels are read.
    throw corrupted();
  }
}

function decoderOptions(): sharp.SharpOptions {
  return {
    // A truncated JPEG or a bad PNG checksum is an error, not a grey image.
    failOn: 'warning',
    limitInputPixels: PHOTO_MAX_SIDE * PHOTO_MAX_SIDE,
    // Read only the first frame; animation is already refused above.
    animated: false,
  };
}

/** `avatars/<128 random bits as hex>.webp`. */
export function generatePhotoKey(): string {
  return `${PHOTO_KEY_PREFIX}${randomBytes(PHOTO_KEY_RANDOM_BYTES).toString('hex')}.webp`;
}

function unsupported(): UnsupportedMediaTypeException {
  return new UnsupportedMediaTypeException(
    'Only JPEG, PNG and WebP images are allowed',
  );
}

function animated(): BadRequestException {
  return new BadRequestException('Animated images are not allowed');
}

function corrupted(): BadRequestException {
  return new BadRequestException('Image data is corrupted');
}
