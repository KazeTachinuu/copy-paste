import { convex } from './convex.js';
import { api } from '../convex/_generated/api.js';
import { getClientId } from './clientId.js';

// Normalize a Convex error into an Error with .status (and .retryAfter when rate limited).
// Only ConvexError data survives in production; plain error messages are stripped.
function toApiError(error, fallback) {
  let data = error.data ?? null;
  try {
    const match = !data && error.message?.match(/\{.*\}/);
    if (match) data = JSON.parse(match[0]);
  } catch {}

  if (data?.kind === 'RateLimited') {
    const err = new Error('Rate limited');
    err.status = 429;
    const retryMs = (data.retryAt || Date.now()) - Date.now();
    err.retryAfter = Math.max(0, Math.ceil(retryMs / 1000));
    return err;
  }

  const err = new Error(error.message || fallback);
  err.status = data?.kind === 'NotFound' ? 404 : 500;
  return err;
}

/**
 * Create a new paste
 * @param {Object} data - { text, customCode, addImages, removeImages, edit }
 *   addImages / removeImages: storage ids to attach to or drop from the paste
 *   edit: { code, key } to update a quick paste this device created
 * @returns {Promise<Object>} - { code, text, expiresAt, editKey }
 */
export async function createPaste(data) {
  try {
    return await convex.mutation(api.pastes.createPaste, {
      text: data.text,
      customCode: data.customCode || undefined,
      addImages: data.addImages,
      removeImages: data.removeImages,
      edit: data.edit,
      clientId: getClientId(),
    });
  } catch (error) {
    throw toApiError(error, 'Failed to create paste');
  }
}

/**
 * Upload an image blob to storage
 * @param {Blob} blob
 * @returns {Promise<string>} storage id to pass in createPaste's addImages
 */
export async function uploadImage(blob) {
  try {
    const url = await convex.mutation(api.pastes.generateUploadUrl, { clientId: getClientId() });
    const res = await fetch(url, { method: 'POST', headers: { 'Content-Type': blob.type }, body: blob });
    if (!res.ok) throw new Error(`Upload failed (${res.status})`);
    return (await res.json()).storageId;
  } catch (error) {
    throw toApiError(error, 'Failed to upload image');
  }
}

/**
 * Get a paste by code (one-time query)
 * @param {string} code
 * @returns {Promise<Object>} - { text, expiresAt, images: [{ url, id? }] }
 */
export async function getPaste(code) {
  try {
    return await convex.query(api.pastes.getPaste, { code });
  } catch (error) {
    throw toApiError(error, 'Failed to get paste');
  }
}

/**
 * Subscribe to paste updates (reactive query)
 * @param {string} code
 * @param {Function} callback - Called with updated data (null if not found/expired)
 * @returns {Function} Unsubscribe function
 */
export function subscribeToPaste(code, callback) {
  return convex.onUpdate(api.pastes.watchPaste, { code }, (data) => {
    callback(data);
  });
}
