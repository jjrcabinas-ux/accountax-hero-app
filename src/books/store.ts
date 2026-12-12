/**
 * The phone's stand-in for the web app's src/lib/store.ts (not copied).
 *
 * The web keeps the books in IndexedDB with an in-memory copy; the phone keeps
 * only the memory copy, filled by the live Firestore listeners in sync.ts.
 * The copied modules call getItem/setItem/removeItem/booksRevision exactly as
 * they do on the web.
 */

const mem = new Map<string, string>();
let revision = 0;
const listeners = new Set<() => void>();

const bump = () => {
  revision++;
  listeners.forEach((l) => l());
};

export const booksRevision = () => revision;
export const subscribeStore = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export const getItem = (k: string) => (mem.has(k) ? mem.get(k)! : null);
export function setItem(k: string, v: string) {
  mem.set(k, String(v));
  bump();
}
export function removeItem(k: string) {
  mem.delete(k);
  bump();
}
export function clearBooks() {
  mem.clear();
  bump();
}
export const keys = () => [...mem.keys()];
/** Tells listeners something outside the stored books changed (a load finished, an error). */
export const touch = bump;

/*
 * A few copied modules (tax-tables) still use the global localStorage. Point
 * it at the same memory, so everything reads one copy of the books.
 */
const storage = {
  getItem,
  setItem,
  removeItem,
  clear: clearBooks,
  key: (i: number) => keys()[i] ?? null,
  get length() {
    return mem.size;
  },
};
try {
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true, writable: true });
} catch {
  (globalThis as unknown as { localStorage: typeof storage }).localStorage = storage;
}
