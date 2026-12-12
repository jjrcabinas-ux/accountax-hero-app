// Copied from the web app (src/lib/journal.ts) by scripts/sync-books.mjs — edit it there, not here.
import * as books from "@/books/store";

import { Rec, queuePush, stampChanged } from "@/books/sync";
import { isPosted, type Stateful } from "@/books/record-state";

/** Manual journal entries — the general ledger's book of original entry. */
export type JournalLine = {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  description: string;
  debit: number;
  credit: number;
};

export type JournalEntry = Stateful & {
  /** ACC-02 (T52): this entry reverses on the first day of the next month; the reversal's id is `${id}-rev`. */
  reverses?: boolean;
  /** On a reversal: the entry it reverses. */
  reversalOf?: string;
  /** A customer's deposit (advance) received: Dr cash, Cr Customer Deposits (lib/deposits.ts). */
  depositFor?: { customerId: string; customerName: string };
  id: string;
  number: string; // JE-0001
  date: string; // yyyy-mm-dd
  reference: string; // external ref / document no. (optional)
  memo: string;
  lines: JournalLine[];
  createdAt: string;
};

const KEY = "ath:journal";

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

export function loadEntries(): JournalEntry[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = books.getItem(KEY);
    return raw ? (JSON.parse(raw) as JournalEntry[]) : [];
  } catch {
    return [];
  }
}

/** Posted entries only — what the ledger and reports are built from. The Journal screen uses loadEntries(). */
export function loadPostedEntries(): JournalEntry[] {
  return loadEntries().filter(isPosted);
}

export function saveEntries(list: JournalEntry[]) {
  if (typeof window === "undefined") return;
  // Local first, then pushed in the background — see lib/sync.ts.
  const stamped = stampChanged("journal", list as unknown as Rec[]);
  books.setItem(KEY, JSON.stringify(stamped));
  queuePush("journal", stamped);
}

export function upsertEntry(entry: JournalEntry): JournalEntry[] {
  const list = loadEntries();
  const i = list.findIndex((x) => x.id === entry.id);
  if (i >= 0) list[i] = entry;
  else list.push(entry);
  saveEntries(list);
  return list;
}

export function deleteEntry(id: string): JournalEntry[] {
  const list = loadEntries().filter((e) => e.id !== id);
  saveEntries(list);
  return list;
}

export const getEntry = (id: string): JournalEntry | null => loadEntries().find((e) => e.id === id) || null;

export function nextEntryNumber(): string {
  const nums = loadEntries()
    .map((e) => parseInt((e.number.match(/(\d+)$/) || [])[1] || "", 10))
    .filter((n) => !isNaN(n));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `JE-${String(next).padStart(4, "0")}`;
}

/** Debit/credit totals and whether the entry balances. */
export function entryTotals(lines: Pick<JournalLine, "debit" | "credit">[]) {
  let debit = 0;
  let credit = 0;
  for (const l of lines) {
    debit += Number(l.debit) || 0;
    credit += Number(l.credit) || 0;
  }
  debit = round2(debit);
  credit = round2(credit);
  return { debit, credit, difference: round2(debit - credit), balanced: Math.abs(debit - credit) < 0.005 && debit > 0 };
}

export { peso } from "@/books/money";

/** The first day of the month after a yyyy-mm-dd date. */
export function firstOfNextMonth(d: string): string {
  const [y, m] = d.split("-").map(Number);
  return m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, "0")}-01`;
}

/**
 * The reversing entry for an accrual or adjustment (PRD ACC-02, T52): the
 * same lines with debits and credits swapped, dated the first day of the next
 * month, linked both ways. Its id follows the original's so re-saving updates it.
 */
export function reversalFor(e: JournalEntry): JournalEntry {
  return {
    id: `${e.id}-rev`,
    number: `${e.number}-R`,
    date: firstOfNextMonth(e.date),
    reference: e.reference,
    memo: `Reversal of ${e.number}${e.memo ? ` — ${e.memo}` : ""}`,
    lines: e.lines.map((l) => ({ ...l, id: `${l.id}-r`, debit: l.credit, credit: l.debit })),
    createdAt: new Date().toISOString(),
    reversalOf: e.id,
    ...(e.state ? { state: e.state } : {}),
  };
}

/** Save an entry and keep its reversal in step: made, updated, or voided when the box is cleared. */
export function saveWithReversal(e: JournalEntry): JournalEntry[] {
  upsertEntry(e);
  const revId = `${e.id}-rev`;
  const existing = loadEntries().find((x) => x.id === revId);
  if (e.reverses) return upsertEntry({ ...reversalFor(e), createdAt: existing?.createdAt ?? new Date().toISOString() });
  if (existing && existing.state !== "void" && !existing.voided) {
    const draftish = existing.state === "draft" || existing.state === "review";
    return draftish ? deleteEntry(revId) : upsertEntry({ ...existing, state: "void", voided: true, voidedAt: new Date().toISOString() });
  }
  return loadEntries();
}
