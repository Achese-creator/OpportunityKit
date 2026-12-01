// The delete key for a brief this device created. It lives only in this device's localStorage, under its own key
// (never mixed with checklist ticks), and nothing else about deleting is stored. The key is never put in a URL,
// shared text or the page, and every access is guarded because storage can be blocked, full or missing.
import { getStorage } from './checklist.js';

const KEY_PREFIX = 'opportunitykit:delete:';
export const deleteKey = (briefId) => `${KEY_PREFIX}${briefId}`;
export const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 256 bits, base64url

/** Saves the key. Returns true only if it can be read back, so the caller can warn when it could not be kept. */
export function saveDeleteKey(win, briefId, key) {
  try {
    const storage = getStorage(win);
    if (!storage || typeof key !== 'string' || !KEY_SHAPE.test(key)) return false;
    storage.setItem(deleteKey(briefId), key);
    return storage.getItem(deleteKey(briefId)) === key;
  } catch { return false; }
}

/** The stored key, or null when there is none, it is malformed, or storage can't be read. */
export function loadDeleteKey(win, briefId) {
  try {
    const value = getStorage(win)?.getItem(deleteKey(briefId));
    return typeof value === 'string' && KEY_SHAPE.test(value) ? value : null;
  } catch { return null; }
}

/** Removes the key. Returns false if storage refused. */
export function clearDeleteKey(win, briefId) {
  try { getStorage(win)?.removeItem(deleteKey(briefId)); return true; } catch { return false; }
}
