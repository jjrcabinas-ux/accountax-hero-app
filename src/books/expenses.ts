// Copied from the web app (src/lib/expenses.ts) by scripts/sync-books.mjs — edit it there, not here.
import * as books from "@/books/store";

import { Rec, queuePush, stampChanged } from "@/books/sync";
import { isPosted, stateBadge, type Stateful } from "@/books/record-state";
import { submissionFor } from "@/books/review";

import { Payment, VatClass, round2 } from "@/books/invoices";
import { currentVatRate } from "@/books/tax-tables";
import type { AttachmentRef } from "@/books/attachment-types";
import { AtcEntry, atcByCode, legacyAtc, loadAtcTable } from "@/books/atc";
import type { PayeeType } from "@/books/suppliers";
import { isVatRegistered } from "@/books/eis";

/** A line on a bill/expense: an expense (or other) account and an amount. */
export type ExpenseLine = {
  id: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  description: string;
  amount: number; // as entered (VAT-inclusive or exclusive per the bill)
  vat: VatClass;
  /**
   * The expanded-withholding ATC for this line (lib/atc.ts), on a bill that
   * withholds. Its rate × the line's VAT-exclusive amount is the line's EWT.
   * Bills saved before this field have none: their single rate stands.
   */
  atc?: string;
  /**
   * How a VATable line's input VAT is used (Technical Design §6, 2550Q Item 53):
   * "creditable" — wholly for VATable or zero-rated sales;
   * "attributable" — directly for VAT-exempt sales (not creditable);
   * "common" — for both, so the exempt share (exempt ÷ total sales) is not creditable.
   * Unset: Common in a quarter with exempt sales, else Creditable.
   */
  inputVatTreatment?: InputVatTreatment;
  /**
   * The supplier charged VAT, but this business can't claim it (it isn't
   * VAT-registered): the VAT is part of the cost, posted into the expense
   * account, and the EWT base stays the amount before VAT (PRD §7). Unset:
   * follows the business profile (lib/eis.ts isVatRegistered).
   */
  vatNotClaimable?: boolean;
};

/** A VATable line whose VAT is input tax the business can claim. */
export const vatClaimable = (l: Pick<ExpenseLine, "vat" | "vatNotClaimable">, vatRegistered: boolean = isVatRegistered()) =>
  l.vat === "vatable" && !(l.vatNotClaimable ?? !vatRegistered);

export type InputVatTreatment = "creditable" | "attributable" | "common";
export const INPUT_VAT_LABEL: Record<InputVatTreatment, string> = { creditable: "Creditable", attributable: "For exempt sales", common: "Common" };

export type ExpenseStatus = "open" | "partial" | "paid";

/** A bill / recorded expense. Payments reuse the shared Payment shape (EWT = taxWithheld). */
export type Expense = Stateful & {
  /**
   * "return": a purchase return / supplier credit memo (PR-####, T50) against
   * one bill (appliesTo). Its lines are what came off, as positive amounts; it
   * reverses that much expense, input VAT and EWT, by its own date, and lowers
   * the bill's balance. Returns share the store but loadExpenses leaves them out.
   */
  kind?: "bill" | "return";
  appliesTo?: string;
  appliesToNumber?: string;
  /** An open bill brought in with the opening balances (T42): its balance is in the opening entry, not a purchase of this period. */
  opening?: boolean;
  id: string;
  number: string; // BILL-0001
  supplierId: string;
  supplierName: string;
  supplierTin: string;
  date: string; // yyyy-mm-dd
  dueDate: string;
  terms: string;
  amountsAre: "exclusive" | "inclusive";
  lines: ExpenseLine[];
  // Expanded withholding tax accrued at bill date (reduces the supplier payable).
  withholds?: boolean;
  withholdingRate?: number; // e.g. 0.02
  ewt?: number; // EWT amount
  memo: string;
  status: ExpenseStatus;
  payments?: Payment[];
  /** Files on this bill — the supplier's invoice or receipt (T49). */
  attachments?: AttachmentRef[];
  /**
   * Goods imported, cleared through Customs: kept off the SLP and listed on
   * the importation schedule, with the VAT paid to the BOC on 2550Q items
   * 46 (VATable) and 49 (VAT-exempt). Absent = a domestic purchase.
   */
  importation?: Importation;
  createdAt: string;
};

export type Importation = {
  /** Import entry / IEIRD number. */
  entryNo: string;
  assessmentDate: string;
  releaseDate: string;
  countryOfOrigin: string;
  /** Dutiable value in pesos, and charges before release (freight, insurance, duties…). */
  dutiableValue: number;
  chargesBeforeRelease: number;
  /** The BOC official receipt for the VAT paid, and its date. */
  orNumber: string;
  vatPaidDate: string;
};

export const isImportation = (e: Pick<Expense, "importation">) => !!e.importation;

const KEY = "ath:expenses";

export const newId = () => `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

export const isPurchaseReturn = (e: Pick<Expense, "kind">) => e.kind === "return";

/** Bills and expenses (purchase returns left out: every caller that adds up purchases reads this). */
export function loadExpenses(): Expense[] {
  return loadExpenseDocs().filter((e) => !isPurchaseReturn(e));
}

/** Everything in the store, purchase returns included (backup and restore). */
export function loadExpenseDocs(): Expense[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = books.getItem(KEY);
    return raw ? (JSON.parse(raw) as Expense[]).map((e) => (isPurchaseReturn(e) ? { ...e, payments: [] } : { ...e, payments: e.payments ?? [], status: statusOf(e) })) : [];
  } catch {
    return [];
  }
}

/* ---- Purchase returns (T50) ---- */

/** Purchase returns, whatever their state. */
export const loadPurchaseReturns = (): Expense[] => loadExpenseDocs().filter(isPurchaseReturn);
/** Posted purchase returns: what the books and returns count. */
export const loadPostedReturns = (): Expense[] => loadPurchaseReturns().filter(isPosted);

let retCache: { raw: string | null; byBill: Map<string, number>; pending: Map<string, number> } = { raw: null, byBill: new Map(), pending: new Map() };
function returnMaps() {
  const raw = typeof window === "undefined" ? null : books.getItem(KEY);
  if (raw === retCache.raw) return retCache;
  const byBill = new Map<string, number>();
  const pending = new Map<string, number>();
  try {
    for (const r of raw ? (JSON.parse(raw) as Expense[]) : []) {
      if (!isPurchaseReturn(r) || !r.appliesTo) continue;
      const st = r.state ?? "posted";
      const m = st === "posted" ? byBill : st === "review" || st === "draft" ? pending : null;
      if (m) m.set(r.appliesTo, round2((m.get(r.appliesTo) ?? 0) + netPayable(r)));
    }
  } catch {}
  retCache = { raw, byBill, pending };
  return retCache;
}
/** What posted returns took off this bill's payable (their total less the EWT they reverse). */
export const returnedTotal = (e: { id?: string }) => (e.id ? returnMaps().byBill.get(e.id) ?? 0 : 0);
const pendingReturnTotal = (e: { id?: string }) => (e.id ? returnMaps().pending.get(e.id) ?? 0 : 0);
/** What a new return may still take off the bill: its balance less returns waiting in draft or review. */
export const returnableAmount = (e: PayCtx & { id?: string }) => Math.max(0, round2(expenseBalance(e) - pendingReturnTotal(e)));

/**
 * A posted return as a bill with its amounts negative — so line-by-line sums
 * (2550Q purchases and input VAT, the SLP) take it off in its own period.
 * Not for the ledger, which posts returns on their own (lib/ledger.ts).
 */
export const negated = (r: Expense): Expense => ({ ...r, lines: r.lines.map((l) => ({ ...l, amount: -(Number(l.amount) || 0) })), ...(r.ewt !== undefined ? { ewt: -r.ewt } : {}) });

/** Save the purchase returns (all of them); bills are kept as they are. */
export function savePurchaseReturns(list: Expense[]) {
  saveExpensesRaw([...loadExpenses(), ...list.map((r) => ({ ...r, kind: "return" as const }))]);
}
/** Add or change one purchase return (AP staff with the review workflow on: submitted for review). */
export function upsertPurchaseReturn(saved: Expense): Expense {
  const list = loadPurchaseReturns();
  const i = list.findIndex((x) => x.id === saved.id);
  const r = submissionFor({ ...saved, kind: "return" as const }, i >= 0 ? list[i] : null);
  if (i >= 0) list[i] = r;
  else list.push(r);
  savePurchaseReturns(list);
  return r;
}
export function deletePurchaseReturn(id: string) {
  savePurchaseReturns(loadPurchaseReturns().filter((r) => r.id !== id));
}
export function nextReturnNumber(): string {
  const nums = loadPurchaseReturns().map((e) => parseInt((e.number.match(/(\d+)$/) || [])[1] || "", 10)).filter((n) => !isNaN(n));
  return `PR-${String((nums.length ? Math.max(...nums) : 0) + 1).padStart(4, "0")}`;
}

/** Posted bills only — what the books, returns and reports are built from. Lists and editors use loadExpenses(). */
export function loadPostedExpenses(): Expense[] {
  return loadExpenses().filter(isPosted);
}

/**
 * Save bills. Callers work from loadExpenses(), which leaves purchase returns
 * out, so stored returns are kept — unless the list carries returns itself (a
 * restore), which then replace them.
 */
export function saveExpenses(list: Expense[]) {
  const keep = list.some(isPurchaseReturn) ? [] : loadPurchaseReturns();
  saveExpensesRaw([...list, ...keep]);
}

function saveExpensesRaw(list: Expense[]) {
  if (typeof window === "undefined") return;
  // Local first, then pushed in the background — see lib/sync.ts.
  const stamped = stampChanged("expenses", list as unknown as Rec[]);
  books.setItem(KEY, JSON.stringify(stamped));
  queuePush("expenses", stamped);
}

export function upsertExpense(saved: Expense): Expense[] {
  const list = loadExpenses();
  const i = list.findIndex((x) => x.id === saved.id);
  // AP staff with the review workflow on submit for review instead of posting (lib/review.ts).
  const e = submissionFor(saved, i >= 0 ? list[i] : null);
  if (i >= 0) list[i] = e;
  else list.push(e);
  saveExpenses(list);
  return list;
}

export function getExpense(id: string): Expense | null {
  return loadExpenses().find((e) => e.id === id) || null;
}

export function deleteExpense(id: string): Expense[] {
  const list = loadExpenses().filter((e) => e.id !== id);
  saveExpenses(list);
  return list;
}

export function nextExpenseNumber(): string {
  const nums = loadExpenses()
    .map((e) => parseInt((e.number.match(/(\d+)$/) || [])[1] || "", 10))
    .filter((n) => !isNaN(n));
  const next = (nums.length ? Math.max(...nums) : 0) + 1;
  return `BILL-${String(next).padStart(4, "0")}`;
}

/** Per-line net and input VAT, honouring whether the amount is VAT-inclusive. */
export function lineAmounts(l: ExpenseLine, amountsAre: Expense["amountsAre"]) {
  const gross = round2(Number(l.amount) || 0);
  if (l.vat !== "vatable") return { net: gross, vat: 0, total: gross };
  if (amountsAre === "inclusive") {
    const net = round2(gross / (1 + currentVatRate()));
    return { net, vat: round2(gross - net), total: gross };
  }
  const vat = round2(gross * currentVatRate());
  return { net: gross, vat, total: round2(gross + vat) };
}

export function expenseTotals(e: Pick<Expense, "lines" | "amountsAre">) {
  let subtotal = 0;
  let vat = 0;
  let costVat = 0;
  const reg = isVatRegistered();
  for (const l of e.lines) {
    const a = lineAmounts(l, e.amountsAre);
    subtotal += a.net;
    vat += a.vat;
    if (a.vat && !vatClaimable(l, reg)) costVat += a.vat;
  }
  subtotal = round2(subtotal);
  vat = round2(vat);
  costVat = round2(costVat);
  // vat: all VAT the supplier charged; inputVat: the part that is claimable; costVat: the part that is cost.
  return { subtotal, vat, inputVat: round2(vat - costVat), costVat, total: round2(subtotal + vat) };
}

/* ---- EWT (accrued at the bill) and payment-derived amounts (cash) ---- */

/** True when the bill's lines carry their own ATCs (bills from T16 on). */
export const hasLineAtc = (e: Pick<Expense, "lines">) => e.lines.some((l) => !!l.atc);

/** One line's EWT: its ATC's rate on its VAT-exclusive amount. */
export function lineEwt(l: ExpenseLine, amountsAre: Expense["amountsAre"], table: AtcEntry[] = loadAtcTable()): number {
  const a = atcByCode(l.atc, table);
  return a ? round2(lineAmounts(l, amountsAre).net * (a.rate / 100)) : 0;
}

/** The EWT the lines work out to (per-line ATCs), or the bill's single rate on its subtotal for older bills. */
export function computedEwt(e: Pick<Expense, "lines" | "amountsAre" | "withholdingRate">, table: AtcEntry[] = loadAtcTable()): number {
  if (hasLineAtc(e)) return round2(e.lines.reduce((s, l) => s + lineEwt(l, e.amountsAre, table), 0));
  return round2(expenseTotals(e).subtotal * (e.withholdingRate ?? 0));
}

/** EWT accrued on this bill: the amount saved with it (it may have been typed), else what the lines work out to. */
export const ewtAmount = (e: Pick<Expense, "lines" | "amountsAre" | "withholds" | "withholdingRate" | "ewt">) =>
  e.withholds ? round2(e.ewt ?? computedEwt(e)) : 0;

export type EwtGroup = { atc: string; label: string; rate: number; base: number; tax: number };

/**
 * The bill's EWT by ATC: what the 0619-E, 1601-EQ, QAP and 2307 carry. Lines
 * group by their stored code; an older bill is one group under the code its
 * rate and the supplier's payee type map to. A typed EWT amount that differs
 * from the lines' is spread over the groups in proportion.
 */
export function ewtGroups(e: Pick<Expense, "lines" | "amountsAre" | "withholds" | "withholdingRate" | "ewt">, payee: PayeeType | undefined, table: AtcEntry[] = loadAtcTable()): EwtGroup[] {
  const total = ewtAmount(e);
  if (total <= 0) return [];
  if (!hasLineAtc(e)) {
    const base = expenseTotals(e).subtotal;
    const rate = e.withholdingRate ?? (base ? total / base : 0);
    const a = legacyAtc(rate, payee, table);
    return [{ atc: a?.code ?? "—", label: a?.description ?? `Expanded withholding (${Math.round(rate * 10000) / 100}%)`, rate, base, tax: total }];
  }
  const m = new Map<string, EwtGroup>();
  for (const l of e.lines) {
    if (!l.atc) continue;
    const a = atcByCode(l.atc, table);
    const g = m.get(l.atc) ?? { atc: l.atc, label: a?.description ?? l.atc, rate: (a?.rate ?? 0) / 100, base: 0, tax: 0 };
    g.base = round2(g.base + lineAmounts(l, e.amountsAre).net);
    g.tax = round2(g.tax + lineEwt(l, e.amountsAre, table));
    m.set(l.atc, g);
  }
  const groups = [...m.values()];
  const lineSum = round2(groups.reduce((s, g) => s + g.tax, 0));
  if (Math.abs(lineSum - total) > 0.005 && groups.length) {
    // The typed amount wins; spread it by each group's share (the last takes the rounding).
    let left = total;
    groups.forEach((g, i) => {
      const t = i === groups.length - 1 ? round2(left) : lineSum ? round2((total * g.tax) / lineSum) : round2(total / groups.length);
      left = round2(left - t);
      g.tax = t;
    });
  }
  return groups;
}

/** Amount owed to the supplier = gross total less EWT withheld. */
export const netPayable = (e: Pick<Expense, "lines" | "amountsAre" | "withholds" | "withholdingRate" | "ewt">) =>
  round2(expenseTotals(e).total - ewtAmount(e));

// Posted payments only (lib/record-state.ts): one waiting for review doesn't settle the bill yet.
const pays = (e: Pick<Expense, "payments">) => (e.payments ?? []).filter(isPosted);
export const cashPaid = (e: Pick<Expense, "payments">) => round2(pays(e).reduce((s, p) => s + (Number(p.amount) || 0), 0));

type PayCtx = Pick<Expense, "lines" | "amountsAre" | "withholds" | "withholdingRate" | "ewt" | "payments"> & { id?: string; kind?: Expense["kind"] };
/** What settles the bill: posted payments plus posted purchase returns against it. */
const settledOf = (e: PayCtx) => round2(cashPaid(e) + (e.kind === "return" ? 0 : returnedTotal(e)));
export const expenseBalance = (e: PayCtx) => (e.kind === "return" ? 0 : round2(netPayable(e) - settledOf(e)));
export const overpayment = (e: PayCtx) => Math.max(0, round2(settledOf(e) - netPayable(e)));

export function statusOf(e: PayCtx): ExpenseStatus {
  const paid = settledOf(e);
  if (paid <= 0.005) return "open";
  return expenseBalance(e) > 0.005 ? "partial" : "paid";
}

export const isOverdue = (e: PayCtx & Pick<Expense, "dueDate">, asOf: string) => expenseBalance(e) > 0.005 && e.dueDate < asOf;

export type BadgeTone = "green" | "amber" | "red" | "slate";
export function expenseBadge(e: PayCtx & Pick<Expense, "dueDate"> & Stateful, asOf: string): { label: string; tone: BadgeTone } {
  const pre = stateBadge(e);
  if (pre) return pre;
  const st = statusOf(e);
  if (st === "paid") return { label: "Paid", tone: "green" };
  if (isOverdue(e, asOf)) {
    // Both are yyyy-mm-dd, parsed as UTC midnight, so the difference is whole days.
    const days = Math.max(1, Math.round((Date.parse(asOf) - Date.parse(e.dueDate || asOf)) / 86_400_000));
    return { label: `Overdue ${days} day${days === 1 ? "" : "s"}`, tone: "red" };
  }
  if (st === "partial") return { label: "Partial", tone: "amber" };
  return { label: "Open", tone: "slate" };
}

/** Status colours — text only, matching the invoice statuses. */
export const BADGE_TONE: Record<BadgeTone, string> = {
  green: "text-[var(--green)]",
  amber: "text-[var(--warning)] ",
  red: "text-[var(--danger)] ",
  slate: "text-[var(--nav)]",
};

export { peso } from "@/books/money";

export const TERMS = [
  { label: "Due on receipt", days: 0 },
  { label: "Net 15", days: 15 },
  { label: "Net 30", days: 30 },
  { label: "Net 60", days: 60 },
];

export function addDays(iso: string, days: number): string {
  // Stay in local time end to end — toISOString() is UTC and lands a day early in PH time.
  const d = new Date(iso + "T00:00:00");
  d.setDate(d.getDate() + days);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}
