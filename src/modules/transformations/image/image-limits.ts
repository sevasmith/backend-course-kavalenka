/**
 * The fixed rules of image transformation (2.2, §1.1 and §1.3.2).
 *
 * They are constants, not env variables: the docs fix these numbers and the
 * client relies on them, so they must not differ between deployments. The
 * file size limits are in the config (`TRANSFORMATION_IMAGE_*`).
 */

/** An image is at most this wide and tall, px (→ 400). */
export const IMAGE_MAX_SIDE = 4096;

/**
 * An image has at most this many pixels (→ 400). Equal to 4096 × 4096, so
 * the side limit already implies it; it is separate because the docs name
 * both, and `sharp` takes a pixel count (`limitInputPixels`), not sides.
 */
export const IMAGE_MAX_PIXELS = 16_777_216;

/** JPEG quality when the client sends none. */
export const JPEG_DEFAULT_QUALITY = 85;

/** What replaces transparency in a JPEG when the client sends no color. */
export const JPEG_DEFAULT_BACKGROUND = '#ffffff';

/** Width and height of an SVG that has no size of its own, px. */
export const SVG_DEFAULT_SIDE = 1024;
