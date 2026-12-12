// Copied from the web app (src/lib/carry-forward.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Year-end carry-forward (T26). When the books are locked through the end of a
 * fiscal year, the app saves that year's closing position in one meta record:
 *
 *   balances    every account's net balance (debit − credit) at the year end
 *   vatCarry    excess input VAT carried out of the year's last quarter
 *   keep        older invoices and bills that must stay on the device: still
 *               open, still in draft or review, or with a payment dated after
 *               the year end (a collection in January on a December invoice)
 *
 * From then on the ledger (lib/ledger.ts allPostings) starts from these
 * balances — one "Balance brought forward" posting dated the year end —
 * instead of from the first posting, and the 2550Q walk (lib/bir.ts vatReturn)
 * starts from the quarter after it with the saved carry. Every figure for a
 * date after the year end comes out the same whether or not the older records
 * are on the device, which is what lets sync keep only the current and previous
 * year (lib/sync.ts scope) and load older years on demand (lib/older-years.ts).
 *
 * A carry-forward counts only while the lock still covers its year end:
 * reopening the books before it retires it (and setLock deletes it).
 */
import * as books from "@/books/store";
import { readLock } from "@/books/period-lock";
import { fiscalQuarterOf, fiscalYearOf, fiscalYearRange } from "@/books/fiscal";
import type { Invoice } from "@/books/invoices";
import type { Expense } from "@/books/expenses";

export const CF_PREFIX = "carry-forward-";
export type CarryForward = {
  id: string; // carry-forward-YYYY-MM-DD
  type: "carry-forward";
  through: string; // the fiscal year end
  balances: Record<string, { code: string; name: string; net: number }>;
  vatCarry: number;
  vatQuarter: { y: number; q: 1 | 2 | 3 | 4 };
  keep: { invoices: string[]; expenses: string[] };
  createdAt: number;
  createdBy: string;
  updatedAt?: number;
};

const readMeta = (): { id?: string; type?: string }[] => {
  try {
    const v = JSON.parse(books.getItem("ath:meta") || "[]");
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
};
export const isCarryForward = (r: { id?: string; type?: string } | null | undefined): r is CarryForward => !!r && r.type === "carry-forward" && typeof r.id === "string" && r.id.startsWith(CF_PREFIX);

/** Every saved carry-forward, oldest first — valid or not. */
export function allCarryForwards(meta = readMeta()): CarryForward[] {
  return meta.filter(isCarryForward).sort((a, b) => a.through.localeCompare(b.through));
}

type LockLike = { lockedThrough: string; history?: { at: number; action: string; to: string }[] };
/**
 * Still good: the lock covers its year end, and the books haven't been
 * reopened before that year end since it was saved. A copy that came back
 * from another device after a reopen fails the second test.
 */
export function cfValid(c: CarryForward, lock: LockLike): boolean {
  if (!lock.lockedThrough || c.through > lock.lockedThrough) return false;
  return !(lock.history ?? []).some((h) => h.action === "reopen" && h.at > c.createdAt && (h.to || "") < c.through);
}

/** The latest carry-forward still good, or null. */
export function activeCarryForward(meta = readMeta(), lock: LockLike = readLock()): CarryForward | null {
  const ok = allCarryForwards(meta).filter((c) => cfValid(c, lock));
  return ok.length ? ok[ok.length - 1] : null;
}

/**
 * The year end the device trims to: the latest valid carry-forward that ends
 * before the previous calendar year starts (so the current and previous year
 * always stay whole). Null keeps everything.
 */
export function trimBoundary(today: Date, meta = readMeta(), lock: LockLike = readLock()): CarryForward | null {
  const startOfPrev = `${today.getFullYear() - 1}-01-01`;
  const ok = allCarryForwards(meta).filter((c) => cfValid(c, lock) && c.through < startOfPrev);
  return ok.length ? ok[ok.length - 1] : null;
}

/** Fiscal year ends after `from` (exclusive) up to `to` (inclusive). */
export function yearEndsBetween(from: string, to: string): string[] {
  if (!to) return [];
  const out: string[] = [];
  const first = from ? fiscalYearOf(from) : fiscalYearOf(to) - 30;
  for (let fy = first; fy <= fiscalYearOf(to); fy++) {
    const end = fiscalYearRange(fy).to;
    if ((!from || end > from) && end <= to) out.push(end);
  }
  return out;
}

/** Older invoices and bills that stay on the device after trimming to `through`. */
export function keepAfter(through: string, invoices: Invoice[], expenses: Expense[], invoiceOpen: (i: Invoice) => boolean, expenseOpen: (e: Expense) => boolean): CarryForward["keep"] {
  const unsettled = (r: { state?: string; voided?: boolean }) => !r.voided && (r.state === "draft" || r.state === "review");
  const lateActivity = (pays?: { date?: string }[]) => (pays ?? []).some((p) => (p.date ?? "") > through);
  return {
    invoices: invoices.filter((i) => (i.invoiceDate ?? "") <= through && (unsettled(i) || lateActivity(i.payments) || (!i.voided && i.kind !== "credit" && invoiceOpen(i)))).map((i) => i.id),
    expenses: expenses.filter((e) => (e.date ?? "") <= through && (unsettled(e) || lateActivity(e.payments) || (!e.voided && expenseOpen(e)))).map((e) => e.id),
  };
}

/** The quarter that ends on a fiscal year end. */
export const quarterEnding = (through: string): { y: number; q: 1 | 2 | 3 | 4 } => {
  const f = fiscalQuarterOf(through);
  return { y: f.fy, q: f.q as 1 | 2 | 3 | 4 };
};
