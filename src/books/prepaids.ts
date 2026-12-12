// Copied from the web app (src/lib/prepaids.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Prepayments register. Rent, insurance, subscriptions or licenses paid ahead
 * are recorded as an asset (the bill goes to Prepaid Expenses, or any
 * prepayment account); this register then expenses them evenly, month by
 * month, the way the fixed-asset register depreciates. Nothing is typed each
 * month: the ledger derives the charges (lib/ledger.ts, sourceType
 * "amortization"), Dr the expense account, Cr the prepayment account, dated at
 * each month end, and reports bound them by their own dates.
 *
 * Each prepayment is one record in the synced meta store, "prepaid:<id>".
 */

import * as books from "@/books/store";
import { Rec, queuePush, stampChanged } from "@/books/sync";

const META_KEY = "ath:meta";
const PREFIX = "prepaid:";
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export type Prepaid = {
  id: string;
  number: string; // PP-0001
  name: string; // "Office rent, Jan–Dec 2027"
  amount: number;
  /** First month expensed, yyyy-mm. */
  startMonth: string;
  months: number;
  prepaidAccountId: string;
  expenseAccountId: string;
  /** The bill or document it came from (free text). */
  reference: string;
  /** Stopped early (contract ended): nothing is expensed after this month (yyyy-mm); the rest stays as an asset to deal with. */
  stoppedAfter?: string;
  createdAt: string;
};

function readMeta(): Rec[] {
  try {
    const v = JSON.parse(books.getItem(META_KEY) || "[]");
    return Array.isArray(v) ? (v as Rec[]) : [];
  } catch {
    return [];
  }
}
function writeMeta(list: Rec[]) {
  const stamped = stampChanged("meta", list);
  books.setItem(META_KEY, JSON.stringify(stamped));
  queuePush("meta", stamped);
}

export function loadPrepaids(): Prepaid[] {
  if (typeof window === "undefined") return [];
  return readMeta()
    .filter((r) => typeof r?.id === "string" && r.id.startsWith(PREFIX) && !(r as { deleted?: boolean }).deleted)
    .map((r) => ({ ...(r as unknown as Prepaid), id: r.id.slice(PREFIX.length) }))
    .sort((a, b) => a.number.localeCompare(b.number));
}

export function savePrepaid(p: Prepaid) {
  const others = readMeta().filter((r) => r?.id !== PREFIX + p.id);
  writeMeta([...others, { ...p, id: PREFIX + p.id } as unknown as Rec]);
}

/** Removed: its charges disappear from the books with it (a tombstone keeps other devices from bringing it back). */
export function deletePrepaid(id: string) {
  const others = readMeta().filter((r) => r?.id !== PREFIX + id);
  writeMeta([...others, { id: PREFIX + id, deleted: true } as unknown as Rec]);
}

export function nextPrepaidNumber(): string {
  const n = Math.max(0, ...readMeta().filter((r) => typeof r?.id === "string" && r.id.startsWith(PREFIX)).map((r) => parseInt(String((r as { number?: string }).number ?? "").replace(/\D/g, ""), 10) || 0));
  return `PP-${String(n + 1).padStart(4, "0")}`;
}

const monthEnd = (ym: string) => {
  const [y, m] = ym.split("-").map(Number);
  return `${ym}-${String(new Date(y, m, 0).getDate()).padStart(2, "0")}`;
};
const addMonths = (ym: string, n: number) => {
  const [y, m] = ym.split("-").map(Number);
  const t = y * 12 + (m - 1) + n;
  return `${Math.floor(t / 12)}-${String((t % 12) + 1).padStart(2, "0")}`;
};

/** The monthly charges: equal amounts, the last one taking the rounding, dated at month ends. */
export function prepaidSchedule(p: Prepaid): { date: string; amount: number }[] {
  const n = Math.max(1, Math.round(p.months) || 1);
  const total = r2(Number(p.amount) || 0);
  if (total <= 0 || !/^\d{4}-\d{2}$/.test(p.startMonth)) return [];
  const each = r2(total / n);
  const out: { date: string; amount: number }[] = [];
  let done = 0;
  for (let i = 0; i < n; i++) {
    const ym = addMonths(p.startMonth, i);
    if (p.stoppedAfter && ym > p.stoppedAfter) break;
    const amount = i === n - 1 ? r2(total - done) : each;
    out.push({ date: monthEnd(ym), amount });
    done = r2(done + amount);
  }
  return out;
}

/** What has been expensed by a date, and what is still prepaid. */
export function prepaidAsOf(p: Prepaid, asOf: string) {
  const expensed = r2(prepaidSchedule(p).reduce((s, m) => s + (m.date <= asOf ? m.amount : 0), 0));
  return { expensed, remaining: r2((Number(p.amount) || 0) - expensed) };
}

export const lastMonth = (p: Prepaid) => addMonths(p.startMonth, Math.max(1, Math.round(p.months) || 1) - 1);
