// The edit keys of boards this device created. They live only in this device's localStorage, under their own key (never mixed with
// delete keys or checklist ticks), as a map: board id -> { key, title }. The map lets "Your boards on this device" list boards.
// A key is never put in a URL, the page or shared text, and every access is guarded because storage can be blocked, full or missing.
import { getStorage } from './checklist.js';

export const BOARDS_KEY = 'opportunitykit:boards';
export const KEY_SHAPE = /^[A-Za-z0-9_-]{43}$/; // 256 bits, base64url
const ID_SHAPE = /^[A-Za-z0-9-]{1,64}$/;

/** The stored map, keeping only well-formed entries. Anything unreadable counts as empty. */
function readMap(win) {
  const out = {};
  try {
    const raw = getStorage(win)?.getItem(BOARDS_KEY);
    const parsed = raw ? JSON.parse(raw) : null;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      for (const id of Object.keys(parsed)) {
        const e = parsed[id];
        if (ID_SHAPE.test(id) && e && typeof e.key === 'string' && KEY_SHAPE.test(e.key)) out[id] = { key: e.key, title: typeof e.title === 'string' ? e.title : '' };
      }
    }
  } catch { /* nothing usable */ }
  return out;
}

/** Saves a board's key and title. Returns true only if it can be read back, so the caller can warn when it could not be kept. */
export function saveBoard(win, id, key, title) {
  try {
    const storage = getStorage(win);
    if (!storage || !ID_SHAPE.test(String(id)) || typeof key !== 'string' || !KEY_SHAPE.test(key)) return false;
    const map = readMap(win);
    map[id] = { key, title: String(title ?? '').slice(0, 80) };
    storage.setItem(BOARDS_KEY, JSON.stringify(map));
    return readMap(win)[id]?.key === key;
  } catch { return false; }
}

/** The stored key for a board, or null when there is none, it is malformed, or storage can't be read. */
export function loadBoardKey(win, id) {
  return readMap(win)[id]?.key ?? null;
}

/** The boards made on this device, as { id, title }. Keys are never returned. */
export function listBoards(win) {
  const map = readMap(win);
  return Object.keys(map).map((id) => ({ id, title: map[id].title }));
}

/** Removes one board's entry (after the board was deleted). Returns false if storage refused. */
export function removeBoard(win, id) {
  try {
    const storage = getStorage(win);
    if (!storage) return false;
    const map = readMap(win);
    if (!(id in map)) return true;
    delete map[id];
    if (Object.keys(map).length === 0) storage.removeItem(BOARDS_KEY); else storage.setItem(BOARDS_KEY, JSON.stringify(map));
    return true;
  } catch { return false; }
}
