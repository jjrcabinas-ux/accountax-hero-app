// Copied from the web app (src/lib/period-lock.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * The period lock (Technical Design §6). Once a month or quarter is filed, the
 * owner or the accountant locks the books through its last day. Nothing dated
 * on or before that day can then be added, changed, voided or deleted — not
 * an invoice, bill, journal entry or Z-reading, and not a collection or
 * payment on one. Reopening needs a reason, and every lock and reopen is kept
 * in the record's history and in the change log.
 *
 * The lock is one record in the synced meta store, "period-lock". This module
 * only reads it and applies it (lib/sync.ts stampChanged calls guardLocked on
 * every save), so it imports nothing from sync.ts. firestore.rules reads the
 * same record and refuses writes into a locked period.
 */

import * as books from "@/books/store";
import type { SyncedKey } from "@/books/sync-keys";

export const LOCK_ID = "period-lock";
const META_KEY = "ath:meta";
/** Fired on window when a save into a locked period was undone; detail: { store, count, through }. */
export const LOCKED_EVENT = "ath:period-locked";

export type LockAction = "lock" | "reopen";
export type LockEvent = { at: number; by: string; action: LockAction; from: string; to: string; reason: string };
export type PeriodLock = { id: typeof LOCK_ID; lockedThrough: string; history: LockEvent[] };

type R = Record<string, unknown> & { id: string };

/** Stores whose records belong to a date, and the field that dates them. */
// "tax" holds return settings and drafts (undated, so never locked) and tax payments (dated).
export const LOCK_FIELD: Partial<Record<SyncedKey, string>> = { invoices: "invoiceDate", expenses: "date", journal: "date", pos: "date", tax: "date" };

export function readLock(): PeriodLock {
  try {
    const v = JSON.parse(books.getItem(META_KEY) || "[]");
    const r = Array.isArray(v) ? v.find((x) => x?.id === LOCK_ID) : null;
    if (r) return { id: LOCK_ID, lockedThrough: typeof r.lockedThrough === "string" ? r.lockedThrough : "", history: Array.isArray(r.history) ? r.history : [] };
  } catch {}
  return { id: LOCK_ID, lockedThrough: "", history: [] };
}

/** The last locked day ("YYYY-MM-DD"), or "" when nothing is locked. */
export const lockedThrough = () => readLock().lockedThrough;

/** Is this date inside the locked period? An empty date belongs to no period, so it is never locked. */
export function isLocked(date: string | undefined | null, through = lockedThrough()): boolean {
  return !!through && !!date && String(date) <= through;
}

/** The lock record after a change: either lock through `to` (later than now) or reopen back to `to` ("" opens everything). */
export function nextLock(cur: PeriodLock, to: string, by: string, reason: string, at = Date.now()): { ok: true; rec: PeriodLock; action: LockAction } | { ok: false; error: string } {
  if (to && !/^\d{4}-\d{2}-\d{2}$/.test(to)) return { ok: false, error: "Pick a date." };
  if (to === cur.lockedThrough) return { ok: false, error: "The books are already locked through that day." };
  const action: LockAction = !cur.lockedThrough || (to && to > cur.lockedThrough) ? "lock" : "reopen";
  const why = reason.trim().slice(0, 300);
  if (action === "reopen" && !why) return { ok: false, error: "Say why the period is being reopened." };
  const ev: LockEvent = { at, by, action, from: cur.lockedThrough, to, reason: why };
  return { ok: true, action, rec: { id: LOCK_ID, lockedThrough: to, history: [...cur.history, ev].slice(-200) } };
}

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const strip = (r: R, keys: string[]) => {
  const o: Record<string, unknown> = { ...r };
  for (const k of keys) delete o[k];
  return o;
};
type Pay = { id: string; date?: string };
const paysOf = (r: R | null | undefined): Pay[] => (Array.isArray(r?.payments) ? (r!.payments as Pay[]) : []);

/** True when every payment dated in the locked period is the same before and after (none added, changed or removed). */
function lockedPaymentsKept(before: Pay[], after: Pay[], through: string): boolean {
  const a = new Map(after.map((p) => [p.id, p]));
  const b = new Map(before.map((p) => [p.id, p]));
  for (const p of before) if (isLocked(p.date, through) && !same(p, a.get(p.id))) return false;
  for (const p of after) if (isLocked(p.date, through) && !same(p, b.get(p.id))) return false;
  return true;
}

/** What may still change on a document dated in the locked period: payments dated after it, its status and its "sent" stamps (mirrors firestore.rules). */
const LOCKED_DOC_EDITABLE = ["payments", "status", "sentAt", "sentLog", "updatedAt"];

/**
 * One save, checked against the lock. Returns the list to keep — any record
 * that would change the locked period put back as it was (or left out, if
 * new; or put back, if deleted) — and how many were undone.
 */
export function guardLocked<T extends R>(k: SyncedKey, list: T[], prev: Map<string, R>, through = lockedThrough()): { list: T[]; undone: number } {
  const field = LOCK_FIELD[k];
  if (!field || !through) return { list, undone: 0 };
  const dated = (r: R | null | undefined) => isLocked(String(r?.[field] ?? ""), through);
  let undone = 0;
  const out: T[] = [];
  const kept = new Set<string>();
  for (const r of list) {
    kept.add(r.id);
    const old = prev.get(r.id);
    if (old && same(strip(old, ["updatedAt"]), strip(r, ["updatedAt"]))) {
      out.push(r);
      continue;
    }
    let ok: boolean;
    if (!old) ok = !dated(r) && lockedPaymentsKept([], paysOf(r), through);
    // A record saved before payments were a list gets them filled in on load (migrateInvoice); that is not an edit.
    else if (dated(old)) ok = same(strip(old, LOCKED_DOC_EDITABLE), strip(r, LOCKED_DOC_EDITABLE)) && (!Array.isArray(old.payments) || lockedPaymentsKept(paysOf(old), paysOf(r), through));
    else ok = !dated(r) && lockedPaymentsKept(paysOf(old), paysOf(r), through);
    if (ok) out.push(r);
    else {
      undone++;
      if (old) out.push(old as T);
    }
  }
  // Deleting a record of the locked period (or one carrying a payment in it) is undone too.
  for (const [id, old] of prev) {
    if (kept.has(id)) continue;
    if (dated(old) || paysOf(old).some((p) => isLocked(p.date, through))) {
      undone++;
      out.push(old as T);
    }
  }
  return { list: out, undone };
}

/** Last day of a month (1–12), as "YYYY-MM-DD". */
export function monthEnd(year: number, month: number): string {
  const d = new Date(Date.UTC(year, month, 0));
  return d.toISOString().slice(0, 10);
}
