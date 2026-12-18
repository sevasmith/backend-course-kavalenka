import { randomBytes } from 'node:crypto';

import {
  BadRequestException,
  Injectable,
  ServiceUnavailableException,
  UnsupportedMediaTypeException,
} from '@nestjs/common';
import type sharpModule from 'sharp';
import type { Metadata, SharpOptions } from 'sharp';

import { apiError, ErrorCode } from '@/core/http/api-error';
import { detectSignature, PNG_SIGNATURE } from '@/core/images/image-signature';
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
} from './photo-pipeline.types';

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

type Sharp = typeof sharpModule;
let loadedSharp: Sharp | undefined;

/**
 * `sharp`, loaded on first use and not when the app starts. `sharp` is a
 * native module: without a binary for this system its `require` throws.
 * Loaded at startup, that would stop the whole app (transformations and
 * every other route included); loaded here, only a photo upload fails,
 * with 503 (1.5 §1.4: "a dependency is unavailable"), and the next upload
 * tries again, since Node does not cache a module that threw.
 *
 * Called outside the `try` blocks below, so a missing library is never
 * mistaken for a corrupted file (400). The library's message is dropped:
 * it can contain server paths.
 */
function loadSharp(): Sharp {
  if (!loadedSharp) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      loadedSharp = require('sharp') as Sharp;
    } catch {
      throw new ServiceUnavailableException(
        apiError(
          ErrorCode.SERVICE_UNAVAILABLE,
          'Photo processing is temporarily unavailable',
        ),
      );
    }
  }
  return loadedSharp;
}

/**
 * Header only, no full decode yet. `limitInputPixels` refuses a
 * "decompression bomb" (a tiny file that declares a huge image) before any
 * pixels are allocated. `pages` still counts every frame of a WebP.
 */
async function readMetadata(data: Buffer): Promise<Metadata> {
  const sharp = loadSharp();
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
  const sharp = loadSharp();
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

function decoderOptions(): SharpOptions {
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
