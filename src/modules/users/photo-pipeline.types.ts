/** The image formats a photo upload may use (1.5, "Validating and Normalizing the Photo"). */
export type PhotoFormat = 'jpeg' | 'png' | 'webp';

/** The declared `Content-Type` of each allowed format. */
export const PHOTO_MIME_TYPES: Record<string, PhotoFormat> = {
  'image/jpeg': 'jpeg',
  'image/png': 'png',
  'image/webp': 'webp',
};

/** The decoded image must be at least this wide and tall, px. */
export const PHOTO_MIN_SIDE = 64;
/** ...and at most this wide and tall, px. */
export const PHOTO_MAX_SIDE = 4096;
/** The stored WebP fits inside this square, px. Smaller images stay as they are. */
export const PHOTO_OUTPUT_SIDE = 1024;
/** The stored WebP is at most this big, bytes (2 MiB). */
export const PHOTO_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
/** WebP quality: small files with no visible loss for an avatar. */
export const PHOTO_WEBP_QUALITY = 80;
/** Random bytes in the object key: 16 bytes = 128 bits. */
export const PHOTO_KEY_RANDOM_BYTES = 16;
/** Folder prefix of every photo key in storage. */
export const PHOTO_KEY_PREFIX = 'avatars/';

/** The result of the pipeline: what to write to storage, and under which key. */
export interface NormalizedPhoto {
  /** New opaque key: `avatars/<32 hex chars>.webp`. No user id, no file name. */
  key: string;
  /** One WebP frame, no metadata, at most 1024×1024 and 2 MiB. */
  data: Buffer;
}
