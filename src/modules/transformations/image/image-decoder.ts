import type { SharpOptions } from 'sharp';

import { ImageFormatError } from './image-format-error';
import { IMAGE_MAX_PIXELS } from './image-limits';

/** How every image direction (2.2) opens a file with sharp. */
export const DECODER_OPTIONS: SharpOptions = {
  // A cut JPEG or a bad PNG checksum is an error, not a half-grey image.
  failOn: 'warning',
  // Refuses a "decompression bomb" (a tiny file that declares a huge
  // image) from its header, before memory for the pixels is taken.
  limitInputPixels: IMAGE_MAX_PIXELS,
};

/**
 * Runs sharp and turns any of its errors into a `bad_request`. The message
 * is dropped, since it may describe the file.
 */
export async function decode<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch {
    throw new ImageFormatError('The image is corrupted or too large');
  }
}
