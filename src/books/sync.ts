/**
 * The phone's stand-in for the web app's src/lib/sync.ts.
 *
 * The accounting modules copied from the web (ledger, invoices, expenses…)
 * read and write the book store synchronously and call stampChanged/queuePush
 * on save. Here the store (./store.ts) is an in-memory map filled by live Firestore
 * listeners on firms/{firm}/{store}, and queuePush writes changed records
 * straight back. Same documents, same ids, same updatedAt stamps as the web,
 * so both apps read and write one set of books.
 *
 * Deliberate differences from the web:
 *  - the phone never deletes server records (no delete actions on the phone);
 *  - nothing is pushed for a store until its first snapshot has arrived, so a
 *    half-loaded cache can't seed defaults (e.g. a fresh chart of accounts)
 *    over real books.
 */
import { collection, doc, onSnapshot, setDoc, type Unsubscribe } from 'firebase/firestore';

import { auth, db } from '@/lib/firebase';

import { guardLocked } from './period-lock';
import * as books from './store';
import { SYNCED, type SyncedKey } from './sync-keys';

export { SYNCED, type SyncedKey };
export type Rec = { id: string; updatedAt?: number; [k: string]: unknown };
export type Role = 'owner' | 'ar' | 'ap' | 'accountant' | 'viewer';

export const isConfigured = () => true;

export const subscribeBooks = books.subscribeStore;
export const booksVersion = books.booksRevision;
const bump = books.touch;

/* ---- which books, and what this person may touch (mirrors the web's MEMBER_STORES and firestore.rules) ---- */

const ALL_BOOKS: readonly SyncedKey[] = ['invoices', 'expenses', 'customers', 'suppliers', 'journal', 'assets', 'coa', 'pos', 'tax', 'meta'];
const READ: Record<Role, readonly SyncedKey[]> = {
  owner: ALL_BOOKS,
  accountant: ALL_BOOKS,
  viewer: ALL_BOOKS,
  ar: ['invoices', 'customers', 'coa', 'meta'],
  ap: ['expenses', 'suppliers', 'coa', 'meta'],
};
// The phone never saves tax returns, so no role writes "tax" from here.
const WRITE: Record<Role, readonly SyncedKey[]> = {
  owner: ALL_BOOKS.filter((k) => k !== 'tax'),
  accountant: ALL_BOOKS.filter((k) => k !== 'tax'),
  viewer: [],
  ar: ['invoices', 'customers', 'meta'],
  ap: ['expenses', 'suppliers'],
};
/** Roles the phone knows; anything else from an older or newer server opens read-only. */
const asRole = (r: string): Role => (r in READ ? (r as Role) : 'viewer');

let firm: string | null = null;
let role: Role = 'owner';
let unsubs: Unsubscribe[] = [];
const loaded = new Set<SyncedKey>();
const failed = new Map<SyncedKey, string>();
/** What the server holds, per store: id → updatedAt. A save pushes only records that differ. */
const shadow = new Map<SyncedKey, Map<string, number>>();
let pushError: string | null = null;
let lockedNotice: string | null = null;

export const canRead = (k: SyncedKey) => READ[role].includes(k);
export const canWrite = (k: SyncedKey) => WRITE[role].includes(k);
export const currentRole = () => role;
export const activeFirmId = () => firm;
/** The web's names for the same two facts (the copied review module asks for them). */
export const firmRole = () => role;
export const userEmail = () => auth.currentUser?.email ?? null;

export function syncStatus() {
  const wanted = READ[role];
  return {
    ready: firm !== null && wanted.every((k) => loaded.has(k)),
    errors: [...failed.entries()],
    pushError,
    lockedNotice,
  };
}

/** The person has seen the save warning. */
export function dismissSyncNotice() {
  pushError = null;
  lockedNotice = null;
  bump();
}

/** Open a set of books: listen to every store this role can read. */
export function attachBooks(firmId: string, r: Role | string) {
  detachBooks();
  firm = firmId;
  role = asRole(r);
  for (const k of READ[role]) {
    unsubs.push(
      onSnapshot(
        collection(db, 'firms', firmId, k),
        (snap) => {
          const recs = snap.docs.map((d) => ({ ...(d.data() as Rec), id: d.id }));
          shadow.set(k, new Map(recs.map((x) => [x.id, Number(x.updatedAt) || 0])));
          loaded.add(k);
          failed.delete(k);
          books.setItem(`ath:${k}`, JSON.stringify(recs));
        },
        (err) => {
          failed.set(k, err.message);
          loaded.add(k);
          bump();
        },
      ),
    );
  }
  bump();
}

/** Close the books and forget everything cached (sign-out). */
export function detachBooks() {
  unsubs.forEach((u) => u());
  unsubs = [];
  firm = null;
  loaded.clear();
  failed.clear();
  shadow.clear();
  pushError = null;
  lockedNotice = null;
  books.clearBooks();
}

/* ---- the two calls the copied modules make on save ---- */

const withoutStamp = (r: Rec) => {
  const { updatedAt, ...rest } = r;
  void updatedAt;
  return JSON.stringify(rest);
};

function readLocal(k: SyncedKey): Rec[] {
  try {
    const v = JSON.parse(books.getItem(`ath:${k}`) || '[]');
    return Array.isArray(v) ? (v as Rec[]) : [];
  } catch {
    return [];
  }
}

/**
 * Stamp only records that changed against the cache (same rule as the web).
 * Like the web: a store this role may only read keeps the server's copy, and
 * nothing dated in a locked period changes (the rules would refuse it).
 */
export function stampChanged<T extends Rec>(k: SyncedKey, list: T[]): T[] {
  if (!canWrite(k)) return readLocal(k) as T[];
  const prev = new Map(readLocal(k).map((r) => [r.id, r]));
  const guarded = guardLocked(k, list, prev);
  if (guarded.undone) {
    list = guarded.list;
    lockedNotice = 'That date is in a closed period, so the change was not saved. Ask the owner or accountant to reopen it.';
    bump();
  }
  const t = Date.now();
  return list.map((r) => {
    const old = prev.get(r.id);
    if (old && withoutStamp(old) === withoutStamp(r)) return { ...r, updatedAt: Number(old.updatedAt) || 0 } as T;
    return { ...r, updatedAt: t } as T;
  });
}

/** Write the records that differ from the server's copy. Never deletes. */
export function queuePush(k: SyncedKey, recs: Rec[]) {
  if (!firm || !canWrite(k) || !loaded.has(k) || failed.has(k)) return;
  const sh = shadow.get(k) ?? new Map<string, number>();
  const changed = recs.filter((r) => r?.id && sh.get(r.id) !== (Number(r.updatedAt) || 0));
  const target = firm;
  for (const r of changed) {
    sh.set(r.id, Number(r.updatedAt) || 0);
    setDoc(doc(db, 'firms', target, k, r.id), r).catch((e: Error & { code?: string }) => {
      // The local copy goes back to the server's on the next snapshot; say so instead of failing quietly.
      pushError = /permission/i.test(`${e.code} ${e.message}`)
        ? "A change wasn't saved: these books don't allow it from this account (the period may be closed, or it needs review on the web)."
        : `A change wasn't saved: ${e.message}`;
      bump();
    });
  }
  shadow.set(k, sh);
}
