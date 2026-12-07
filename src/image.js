// Keep in sync with the same constants in convex/pastes.ts (the server is the authority).
export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
export const MAX_IMAGES = 6;
export const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

// Tuning knobs: longest side in pixels, and WebP quality (0 to 1).
const MAX_DIMENSION = 2560;
const QUALITY = 0.85;

/** Target size for an image: scaled down to fit maxDim, never up. */
export function fitWithin(width, height, maxDim = MAX_DIMENSION) {
  const scale = Math.min(1, maxDim / Math.max(width, height));
  return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
}

function draw(bitmap, type, quality) {
  const { width, height } = fitWithin(bitmap.width, bitmap.height);
  const canvas = Object.assign(document.createElement('canvas'), { width, height });
  canvas.getContext('2d').drawImage(bitmap, 0, 0, width, height);
  return new Promise((resolve) => canvas.toBlob(resolve, type, quality));
}

/**
 * Downscale and re-encode as WebP, keeping the original when that isn't smaller
 * (small PNG screenshots, or browsers without WebP encoding, which fall back to PNG).
 * Re-encoding also drops EXIF metadata such as GPS position.
 * GIFs pass through untouched, a canvas would flatten the animation.
 */
export async function compressImage(file) {
  if (file.type === 'image/gif') return file;
  const bitmap = await createImageBitmap(file);
  const blob = await draw(bitmap, 'image/webp', QUALITY);
  bitmap.close();
  return blob && blob.size < file.size ? blob : file;
}

/** PNG copy of any image blob: the only image type the clipboard API takes everywhere. */
export async function toPng(blob) {
  if (blob.type === 'image/png') return blob;
  const bitmap = await createImageBitmap(blob);
  const canvas = Object.assign(document.createElement('canvas'), { width: bitmap.width, height: bitmap.height });
  canvas.getContext('2d').drawImage(bitmap, 0, 0);
  bitmap.close();
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}
