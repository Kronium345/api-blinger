import sharp, { type Metadata } from 'sharp';
import { AppError, ErrorCode } from '../../lib/errors.js';

export const PHOTO_MAX_EDGE = 1600;
export const THUMB_EDGE = 400;
export const PHOTO_MIN_EDGE = 400;
const MAX_INPUT_PIXELS = 50_000_000;

export interface ProcessedImage {
  full: Buffer;
  thumb: Buffer;
  width: number;
  height: number;
}

const invalid = () => new AppError(400, ErrorCode.INVALID_IMAGE, 'That file is not a photo we can use.');

/**
 * Decodes the upload (anything that isn't a real image is refused), applies the EXIF orientation,
 * then re-encodes as JPEG. sharp writes no metadata unless asked, so EXIF (including GPS location),
 * XMP and ICC profiles are all removed.
 */
export async function processImage(input: Buffer): Promise<ProcessedImage> {
  let meta: Metadata;
  try {
    meta = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS }).metadata();
  } catch {
    throw invalid();
  }
  if (!meta.width || !meta.height || !['jpeg', 'png', 'webp', 'heif'].includes(meta.format)) throw invalid();
  if (Math.min(meta.width, meta.height) < PHOTO_MIN_EDGE) {
    throw new AppError(
      400,
      ErrorCode.IMAGE_TOO_SMALL,
      `Photos need to be at least ${PHOTO_MIN_EDGE} pixels on each side.`,
    );
  }
  try {
    const base = () => sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' }).rotate();
    const { data: full, info } = await base()
      .resize(PHOTO_MAX_EDGE, PHOTO_MAX_EDGE, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 82, mozjpeg: true })
      .toBuffer({ resolveWithObject: true });
    const thumb = await base()
      .resize(THUMB_EDGE, THUMB_EDGE, { fit: 'cover', position: 'attention' })
      .jpeg({ quality: 78, mozjpeg: true })
      .toBuffer();
    return { full, thumb, width: info.width, height: info.height };
  } catch {
    throw invalid();
  }
}
