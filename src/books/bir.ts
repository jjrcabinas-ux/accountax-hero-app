// Copied from the web app (src/lib/bir.ts) by scripts/sync-books.mjs — edit it there, not here.
import { isVatRegistered, percentageTaxRate } from "@/books/eis";
import { dueRules } from "@/books/tax-tables";
import { activeCarryForward } from "@/books/carry-forward";
import { atcNature, legacyAtc, loadAtcTable } from "@/books/atc";
import { paidOn } from "@/books/tax-payments";
import * as books from "@/books/store";

import { fiscalQuarterOf, fiscalQuarterRange, fiscalYearRange } from "@/books/fiscal";
import { Rec, queuePush, stampChanged } from "@/books/sync";
import { Invoice, invoiceTotals, paymentApplied, lineAmounts as invoiceLineAmounts, loadLiveInvoices, loadPostedCredits, round2 } from "@/books/invoices";
import { Expense, ewtGroups, expenseTotals, vatClaimable, lineAmounts as expenseLineAmounts, loadPostedExpenses, loadPostedReturns, negated, netPayable } from "@/books/expenses";
import { PosSale, loadPosSales } from "@/books/pos";
import { isPosted } from "@/books/record-state";
import { PayeeType, loadSuppliers } from "@/books/suppliers";
import { loadAccounts } from "@/books/coa";
import { lineItemOf } from "@/books/lineItems";
import { incomeStatement, lineItemLedger } from "@/books/statements";
import { totalWithholding, withholdingRows } from "@/books/reports";

/*
 * BIR return worksheets, computed from the books.
 *
 *   2550Q   Quarterly VAT return — sales by class and output VAT from invoices
 *           and POS readings; input VAT from bills, capital goods told apart
 *           by the PPE line item; excess input VAT carried from quarter to
 *           quarter; tax credits the owner types in.
 *   0619-E  Monthly remittance of expanded withholding tax — every bill that
 *           withheld, by ATC. EWT is accrued at the bill date in these books,
 *           so a month's remittance is the bills dated in that month.
 *   1601-EQ Quarterly EWT return — the three months, plus the payee schedule
 *           (the QAP): TIN, ATC, base, tax.
 *   1601-C  Compensation withholding — there is no payroll module, so this is
 *           a per-month worksheet the owner fills; it computes the return and
 *           is stored with the firm's data.
 *   1702Q   Quarterly income tax (corporations) — cumulative for the year to
 *           date from the income statement; deductions itemized or OSD; RCIT
 *           at 20% or 25%, MCIT at 2% once it applies; creditable withholding
 *           from the 2307s recorded on collections; prior quarters' payments.
 *
 * These are preparation worksheets: the figures for the form, filed through
 * eBIRForms / eFPS. Penalties are not computed.
 */

const pad2 = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad2(m)}-${pad2(d)}`;
export const lastDay = (y: number, m: number) => new Date(y, m, 0).getDate();
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export type Quarter = 1 | 2 | 3 | 4;
export const quarterOf = (m: number): Quarter => (Math.floor((m - 1) / 3) + 1) as Quarter;
export const quarterMonths = (q: Quarter) => [(q - 1) * 3 + 1, (q - 1) * 3 + 2, q * 3];
export const quarterRange = (y: number, q: Quarter) => ({ from: iso(y, (q - 1) * 3 + 1, 1), to: iso(y, q * 3, lastDay(y, q * 3)) });
export const monthRange = (y: number, m: number) => ({ from: iso(y, m, 1), to: iso(y, m, lastDay(y, m)) });
const inRange = (d: string, r: { from: string; to: string }) => d >= r.from && d <= r.to;

/** Years that have any data, plus the current one — the year picker's choices. */
export function dataYears(): number[] {
  const ys = new Set<number>([new Date().getFullYear()]);
  for (const i of loadLiveInvoices()) ys.add(+i.invoiceDate.slice(0, 4));
  for (const e of loadPostedExpenses()) ys.add(+e.date.slice(0, 4));
  for (const z of loadPosSales()) ys.add(+z.date.slice(0, 4));
  return [...ys].filter((y) => y > 2000).sort((a, b) => b - a);
}

/* ---- Due dates (manual / eBIRForms filers; eFPS groups are staggered a few days later) ---- */
const nextMonth = (y: number, m: number) => (m === 12 ? { y: y + 1, m: 1 } : { y, m: m + 1 });
export const due = {
  vatQuarterly: (y: number, q: Quarter) => {
    const end = fiscalQuarterRange(y, q).to; // quarters of the accounting year
    const n = nextMonth(+end.slice(0, 4), +end.slice(5, 7));
    return iso(n.y, n.m, Math.min(dueRules().vatQuarterDays, lastDay(n.y, n.m)));
  },
  /** 2551Q: the 25th of the month after the quarter, like the 2550Q (RR 3-2024). */
  percentageQuarterly: (y: number, q: Quarter) => {
    const end = fiscalQuarterRange(y, q).to;
    const n = nextMonth(+end.slice(0, 4), +end.slice(5, 7));
    return iso(n.y, n.m, Math.min(dueRules().vatQuarterDays, lastDay(n.y, n.m)));
  },
  ewtMonthly: (y: number, m: number) => {
    const n = nextMonth(y, m);
    return iso(n.y, n.m, dueRules().ewtMonthlyDay);
  },
  ewtQuarterly: (y: number, q: Quarter) => {
    const n = nextMonth(y, q * 3);
    return iso(n.y, n.m, lastDay(n.y, n.m));
  },
  compensationMonthly: (y: number, m: number) => {
    const n = nextMonth(y, m);
    return iso(n.y, n.m, m === 12 ? dueRules().compDecemberDay : dueRules().ewtMonthlyDay);
  },
};

/* ---- The tax store: manual figures that live beside the books ---- */
const KEY = "ath:tax";
export type TaxRec = Rec & { id: string };

export function loadTax(): TaxRec[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = books.getItem(KEY);
    return raw ? (JSON.parse(raw) as TaxRec[]) : [];
  } catch {
    return [];
  }
}
export function getTax<T extends TaxRec>(id: string): T | undefined {
  return loadTax().find((r) => r.id === id) as T | undefined;
}
export function putTax<T extends TaxRec>(rec: T): T[] {
  const list = loadTax();
  const i = list.findIndex((r) => r.id === rec.id);
  if (i >= 0) list[i] = rec;
  else list.push(rec);
  const stamped = stampChanged("tax", list);
  books.setItem(KEY, JSON.stringify(stamped));
  queuePush("tax", stamped);
  return stamped as T[];
}
/** Replace the whole tax store at once (backup restore); syncs like any edit. */
export function saveTax(list: TaxRec[]): TaxRec[] {
  const stamped = stampChanged("tax", list);
  books.setItem(KEY, JSON.stringify(stamped));
  queuePush("tax", stamped);
  return stamped;
}

/* ==================== 2550Q ==================== */

export type VatAdjust = TaxRec & {
  /** Excess input tax brought in from before the books began — only the first quarter uses it. */
  openingExcess?: number;
  vatWithheld?: number; // creditable VAT withheld (BIR 2307 / 2306)
  advancePayments?: number;
  otherCredits?: number;
};
export const vatAdjustId = (y: number, q: Quarter) => `2550q-${y}-Q${q}`;

export type VatQuarterRaw = {
  vatable: number;
  exempt: number;
  zeroRated: number;
  outputVat: number;
  capitalGoods: number; // purchases of capital goods (PPE line item), net of VAT
  otherPurchases: number; // all other VATable purchases, net of VAT
  exemptPurchases: number; // exempt / zero-rated purchases (no input tax)
  importPurchases: number; // VATable importations, net of VAT (item 46A)
  importInputVat: number; // VAT paid on them to the BOC (46B) — part of inputVat
  importExempt: number; // VAT-exempt importations (49A)
  inputVat: number;
  /** VATable purchases of services and of goods other than capital goods (net of VAT); together they are otherPurchases. */
  purchasesServices: number;
  purchasesGoods: number;
  /* Input VAT by use (Schedule 2): */
  inputDirectExempt: number; // directly attributable to VAT-exempt sales
  inputCommon: number; // not directly attributable to any activity
  /** Schedule 2 / Item 53: direct + common × exempt ÷ total sales. Not creditable. */
  attributableInput: number;
  /* EOPT (RA 11976, RR 3-2024) — VAT is on accrual, so credit terms matter: */
  uncollectedOutput: number; // 35B — output VAT on receivables still unpaid after the agreed period lapsed
  recoveredOutput: number; // 36B — output VAT on those receivables collected later
  unpaidInput: number; // 55B — input VAT on payables still unpaid after the agreed period lapsed
  settledInput: number; // 58B — input VAT on those payables paid later
};

/** Sales and purchases from this date on are under EOPT's accrual rules for VAT. */
export const EOPT_EFFECTIVE = "2024-04-27";

const nextQuarter = (y: number, q: Quarter) => (q === 4 ? { y: y + 1, q: 1 as Quarter } : { y, q: (q + 1) as Quarter });
const quarterOfDate = (d: string) => { const f = fiscalQuarterOf(d); return { y: f.fy, q: f.q as Quarter }; };

/**
 * One receivable or payable under EOPT. A sale (or purchase) on credit whose
 * agreed period to pay lapsed in quarter L and is still unpaid at the end of
 * the next quarter D has its VAT deducted in D (items 35 / 55). Whatever is
 * collected (paid) in a later quarter adds the VAT back in that quarter, up to
 * the balance deducted (items 36 / 58). Cash-terms documents and anything
 * dated before EOPT took effect are untouched. Returns every quarter the
 * document touches, so one pass over the books covers every quarter.
 */
function eoptEvents(doc: { date: string; dueDate: string; vat: number; owed: number; paid: { date: string; amount: number }[] }): { key: string; deduct: number; addBack: number }[] {
  if (doc.vat <= 0 || doc.owed <= 0 || doc.date < EOPT_EFFECTIVE || !doc.dueDate || doc.dueDate <= doc.date) return [];
  const lapse = quarterOfDate(doc.dueDate);
  const ded = nextQuarter(lapse.y, lapse.q);
  const dedEnd = fiscalQuarterRange(ded.y, ded.q).to;
  const frac = doc.vat / doc.owed;
  const balanceAtDed = Math.max(0, round2(doc.owed - doc.paid.filter((p) => p.date <= dedEnd).reduce((s, p) => s + p.amount, 0)));
  if (balanceAtDed < 0.005) return [];
  const out = [{ key: qkey(ded.y, ded.q), deduct: round2(balanceAtDed * frac), addBack: 0 }];
  // Collections after the deduction quarter, by the quarter they land in.
  const later = new Map<string, number>();
  for (const p of doc.paid) {
    if (p.date <= dedEnd) continue;
    const k = quarterKeyOf(p.date);
    if (k) later.set(k, (later.get(k) ?? 0) + p.amount);
  }
  for (const [key, paidThisQ] of later) {
    const recovered = Math.min(paidThisQ, balanceAtDed);
    if (recovered > 0.005) out.push({ key, deduct: 0, addBack: round2(recovered * frac) });
  }
  return out;
}

type Eopt = { uncollectedOutput: number; recoveredOutput: number; unpaidInput: number; settledInput: number };
type QuarterDocs = { invoices: Invoice[]; credits: Invoice[]; pos: PosSale[]; expenses: Expense[] };

const qkey = (y: number, q: Quarter) => `${y}-Q${q}`;
/** A date's accounting quarter as a key; months are memoised for the length of one index build. */
let monthKeys: Map<string, string> | null = null;
function quarterKeyOf(date: string): string | null {
  if (!/^\d{4}-\d{2}/.test(date ?? "")) return null;
  const ym = date.slice(0, 7);
  const hit = monthKeys?.get(ym);
  if (hit) return hit;
  const f = quarterOfDate(`${ym}-01`);
  const k = qkey(f.y, f.q);
  monthKeys?.set(ym, k);
  return k;
}

/**
 * Every posted invoice, credit memo, POS reading and bill sorted into its
 * quarter, plus each quarter's EOPT items, in one pass over the books. Kept
 * until the books change (lib/store.ts booksRevision), so the 2550Q's walk
 * from the first quarter no longer rescans every record for every quarter.
 */
type VatIndex = { rev: number; byQ: Map<string, QuarterDocs>; eopt: Map<string, Eopt>; first: { y: number; q: Quarter } | null };
let vatIdx: VatIndex | null = null;

function vatIndex(): VatIndex {
  const rev = books.booksRevision();
  if (vatIdx && vatIdx.rev === rev) return vatIdx;
  monthKeys = new Map();
  try {
    const byQ = new Map<string, QuarterDocs>();
    const slot = (date: string) => {
      const k = quarterKeyOf(date);
      if (!k) return null;
      let d = byQ.get(k);
      if (!d) byQ.set(k, (d = { invoices: [], credits: [], pos: [], expenses: [] }));
      return d;
    };
    const eopt = new Map<string, Eopt>();
    const add = (key: string, f: keyof Eopt, n: number) => {
      let e = eopt.get(key);
      if (!e) eopt.set(key, (e = { uncollectedOutput: 0, recoveredOutput: 0, unpaidInput: 0, settledInput: 0 }));
      e[f] += n;
    };
    let min = "";
    // A posted credit memo settles that much of its invoice, as of the memo date (its VAT is reversed on its own).
    const settledBy = new Map<string, { date: string; amount: number }[]>();
    for (const cm of loadPostedCredits()) {
      slot(cm.invoiceDate)?.credits.push(cm);
      if (cm.appliesTo) settledBy.set(cm.appliesTo, [...(settledBy.get(cm.appliesTo) ?? []), { date: cm.invoiceDate, amount: invoiceTotals(cm).total }]);
    }
    for (const inv of loadLiveInvoices()) {
      if (inv.opening) continue; // opening balances (T42) were reported before the books started here
      slot(inv.invoiceDate)?.invoices.push(inv);
      if (!min || inv.invoiceDate < min) min = inv.invoiceDate;
      const tot = invoiceTotals(inv);
      const paid = (inv.payments ?? []).filter(isPosted).map((p) => ({ date: p.date, amount: paymentApplied(p) }));
      for (const ev of eoptEvents({ date: inv.invoiceDate, dueDate: inv.dueDate, vat: tot.vat, owed: tot.total, paid: [...paid, ...(settledBy.get(inv.id) ?? [])] })) {
        add(ev.key, "uncollectedOutput", ev.deduct);
        add(ev.key, "recoveredOutput", ev.addBack);
      }
    }
    // A posted purchase return (T50) takes its purchases and input VAT off in its own quarter, and settles that much of its bill.
    const returnedBy = new Map<string, { date: string; amount: number }[]>();
    for (const ret of loadPostedReturns()) {
      slot(ret.date)?.expenses.push(negated(ret));
      if (ret.appliesTo) returnedBy.set(ret.appliesTo, [...(returnedBy.get(ret.appliesTo) ?? []), { date: ret.date, amount: netPayable(ret) }]);
    }
    for (const e of loadPostedExpenses()) {
      if (e.opening) continue;
      slot(e.date)?.expenses.push(e);
      if (!min || e.date < min) min = e.date;
      for (const ev of eoptEvents({ date: e.date, dueDate: e.dueDate, vat: expenseTotals(e).inputVat, owed: netPayable(e), paid: [...(e.payments ?? []).filter(isPosted).map((p) => ({ date: p.date, amount: Number(p.amount) || 0 })), ...(returnedBy.get(e.id) ?? [])] })) {
        add(ev.key, "unpaidInput", ev.deduct);
        add(ev.key, "settledInput", ev.addBack);
      }
    }
    for (const z of loadPosSales()) {
      slot(z.date)?.pos.push(z);
      if (!min || z.date < min) min = z.date;
    }
    vatIdx = { rev, byQ, eopt, first: min ? quarterOfDate(min) : null };
    return vatIdx;
  } finally {
    monthKeys = null;
  }
}

const NO_DOCS: QuarterDocs = { invoices: [], credits: [], pos: [], expenses: [] };

/** Items 35, 36, 55 and 58 of the quarter's 2550Q. */
export function eoptVat(y: number, q: Quarter): Eopt {
  const e = vatIndex().eopt.get(qkey(y, q));
  return { uncollectedOutput: round2(e?.uncollectedOutput ?? 0), recoveredOutput: round2(e?.recoveredOutput ?? 0), unpaidInput: round2(e?.unpaidInput ?? 0), settledInput: round2(e?.settledInput ?? 0) };
}

/** The quarter's raw activity from invoices, POS readings and bills. */
export function vatQuarterRaw(y: number, q: Quarter): VatQuarterRaw {
  const r = fiscalQuarterRange(y, q);
  const docs = vatIndex().byQ.get(qkey(y, q)) ?? NO_DOCS;
  const t: VatQuarterRaw = { vatable: 0, exempt: 0, zeroRated: 0, outputVat: 0, capitalGoods: 0, otherPurchases: 0, exemptPurchases: 0, importPurchases: 0, importInputVat: 0, importExempt: 0, inputVat: 0, purchasesServices: 0, purchasesGoods: 0, inputDirectExempt: 0, inputCommon: 0, attributableInput: 0, ...eoptVat(y, q) };
  for (const inv of docs.invoices) {
    if (!inRange(inv.invoiceDate, r)) continue;
    for (const l of inv.lines) {
      const a = invoiceLineAmounts(l, inv.amountsAre);
      if (l.vat === "vatable") {
        t.vatable += a.net;
        t.outputVat += a.vat;
      } else if (l.vat === "zero") t.zeroRated += a.net;
      else t.exempt += a.net;
    }
  }
  // Posted credit memos (sales returns and allowances) reduce the quarter's sales and output VAT, by memo date.
  for (const cm of docs.credits) {
    if (!inRange(cm.invoiceDate, r)) continue;
    for (const l of cm.lines) {
      const a = invoiceLineAmounts(l, cm.amountsAre);
      if (l.vat === "vatable") {
        t.vatable -= a.net;
        t.outputVat -= a.vat;
      } else if (l.vat === "zero") t.zeroRated -= a.net;
      else t.exempt -= a.net;
    }
  }
  for (const z of docs.pos) {
    if (!inRange(z.date, r)) continue;
    t.vatable += z.vatable;
    t.exempt += z.exempt;
    t.zeroRated += z.zeroRated;
    t.outputVat += z.vat;
  }
  const byId = new Map(loadAccounts().map((a) => [a.id, a]));
  // A line with no stated use: Common when the quarter has exempt sales (part of it then serves them), else Creditable.
  const defaultUse = t.exempt > 0.005 ? "common" : "creditable";
  const reg = isVatRegistered();
  for (const e of docs.expenses) {
    if (!inRange(e.date, r)) continue;
    for (const l of e.lines) {
      const a = expenseLineAmounts(l, e.amountsAre);
      if (l.vat !== "vatable") {
        if (e.importation) t.importExempt += a.net;
        else t.exemptPurchases += a.net;
        continue;
      }
      // VAT that can't be claimed (a business that isn't VAT-registered): a purchase with no input tax, at its full cost.
      if (!vatClaimable(l, reg)) {
        t.exemptPurchases += a.total;
        continue;
      }
      const acct = byId.get(l.accountId);
      const li = acct ? lineItemOf(acct) : null;
      const capital = li?.section === "non-current-asset";
      // Goods or services: a top-withholding-agent ATC says (WC/WI158 goods, 160 services); else inventory and cost of sales are goods.
      const nature = atcNature(l.atc);
      if (e.importation) {
        t.importPurchases += a.net;
        t.importInputVat += a.vat;
      } else if (capital) t.capitalGoods += a.net;
      else {
        t.otherPurchases += a.net;
        if (nature === "goods" || (!nature && (li?.id === "inventories" || li?.id === "cost-of-sales"))) t.purchasesGoods += a.net;
        else t.purchasesServices += a.net;
      }
      t.inputVat += a.vat;
      const use = l.inputVatTreatment ?? defaultUse;
      if (use === "attributable") t.inputDirectExempt += a.vat;
      else if (use === "common") t.inputCommon += a.vat;
    }
  }
  for (const k of Object.keys(t) as (keyof VatQuarterRaw)[]) t[k] = round2(t[k]);
  // Schedule 2: the exempt share of common input VAT, by sales (RR 16-2005 §4.110-4).
  const totalSales = t.vatable + t.exempt + t.zeroRated;
  const ratable = totalSales > 0 ? round2((t.inputCommon * t.exempt) / totalSales) : 0;
  t.attributableInput = round2(t.inputDirectExempt + ratable);
  return t;
}

export type VatReturn = VatQuarterRaw & {
  year: number;
  quarter: Quarter;
  from: string;
  to: string;
  due: string;
  totalSales: number;
  carriedOver: number; // excess input tax from the previous quarter
  totalInput: number; // 51B — carried over + this quarter's input VAT
  adjustedOutput: number; // 37B — output VAT less uncollected receivables, plus recoveries
  totalDeductions: number; // 57B — input VAT attributable to exempt sales (53B) + on unpaid payables (55B)
  adjustedDeductions: number; // 59B — 57B less the input VAT restored on settled payables (58B)
  allowableInput: number; // 60B — 51B less 59B
  netVat: number; // 61B — adjusted output − allowable input (negative = excess)
  credits: { vatWithheld: number; advancePayments: number; otherCredits: number; total: number };
  taxPayable: number; // what is due this quarter (never below zero)
  excessToCarry: number; // carried into the next quarter
  adjust: VatAdjust;
};

/** VAT that government customers withheld on collections, by calendar quarter ("2026-4"), from one pass over the invoices (item 16, Schedule 3). */
function vatWithheldByQuarter(): Map<string, number> {
  const m = new Map<string, number>();
  for (const inv of loadLiveInvoices())
    for (const p of inv.payments ?? []) {
      const v = Number(p.vatWithheld) || 0;
      if (v <= 0 || !isPosted(p)) continue;
      const k = `${p.date.slice(0, 4)}-${Math.ceil(+p.date.slice(5, 7) / 3)}`;
      m.set(k, round2((m.get(k) ?? 0) + v));
    }
  return m;
}

/** VAT that government customers withheld on collections dated in the quarter. */
export const vatWithheldFromBooks = (y: number, q: Quarter): number => vatWithheldByQuarter().get(`${y}-${q}`) ?? 0;

/** The earliest quarter with any activity — where the carry-forward chain starts. */
export function firstQuarter(): { y: number; q: Quarter } | null {
  return vatIndex().first;
}

/**
 * The 2550Q for a quarter. Excess input tax rolls forward, so the return is
 * built by walking every quarter from the first one with activity up to the
 * one asked for, carrying each quarter's excess into the next.
 */
export function vatReturn(y: number, q: Quarter): VatReturn {
  // A saved year end (lib/carry-forward.ts) starts the walk after it, with its carry.
  const cf = activeCarryForward();
  const after = cf && (y > cf.vatQuarter.y || (y === cf.vatQuarter.y && q > cf.vatQuarter.q)) ? nextQuarter(cf.vatQuarter.y, cf.vatQuarter.q) : null;
  const start = after ?? firstQuarter() ?? { y, q };
  let carry = after ? cf!.vatCarry : 0;
  let cur = { y: Math.min(start.y, y), q: (start.y < y || (start.y === y && start.q <= q) ? start.q : q) as Quarter };
  let result: VatReturn | null = null;
  let vwh: Map<string, number> | null = null; // read once, only if a quarter needs it
  for (let guard = 0; guard < 200; guard++) {
    const raw = vatQuarterRaw(cur.y, cur.q);
    const adjust = getTax<VatAdjust>(vatAdjustId(cur.y, cur.q)) ?? { id: vatAdjustId(cur.y, cur.q) };
    const carriedOver = round2(carry + (!after && cur.y === start.y && cur.q === start.q ? adjust.openingExcess ?? 0 : 0));
    const totalInput = round2(carriedOver + raw.inputVat);
    const adjustedOutput = round2(raw.outputVat - raw.uncollectedOutput + raw.recoveredOutput);
    // Item 57 = 52 to 56: input VAT attributable to exempt sales (53, Schedule 2) and on unpaid payables (55).
    const totalDeductions = round2(raw.attributableInput + raw.unpaidInput);
    // Settling a payable restores the input VAT that item 55 took away, so it
    // comes off the deductions. (The printed form words item 59 as a "sum" of
    // 57 and 58; that reading would deny the restored credit, so the worksheet
    // follows the substance of RR 3-2024.)
    const adjustedDeductions = round2(totalDeductions - raw.settledInput);
    const allowableInput = round2(totalInput - adjustedDeductions);
    const netVat = round2(adjustedOutput - allowableInput);
    // Creditable VAT withheld: what was typed on the worksheet, else what government customers withheld in the books.
    const vatWithheld = adjust.vatWithheld ?? (vwh ??= vatWithheldByQuarter()).get(`${cur.y}-${cur.q}`) ?? 0;
    const credits = {
      vatWithheld,
      advancePayments: adjust.advancePayments ?? 0,
      otherCredits: adjust.otherCredits ?? 0,
      total: round2(vatWithheld + (adjust.advancePayments ?? 0) + (adjust.otherCredits ?? 0)),
    };
    const afterCredits = round2(netVat - credits.total);
    const taxPayable = Math.max(0, afterCredits);
    // Excess input tax is what rolls forward; excess credits (overpayment) do not
    // become next quarter's input tax on the form, but for a small filer the
    // simplest faithful treatment is to carry the whole negative balance.
    const excessToCarry = afterCredits < 0 ? round2(-afterCredits) : 0;
    const r = fiscalQuarterRange(cur.y, cur.q);
    result = {
      ...raw,
      year: cur.y,
      quarter: cur.q,
      from: r.from,
      to: r.to,
      due: due.vatQuarterly(cur.y, cur.q),
      totalSales: round2(raw.vatable + raw.exempt + raw.zeroRated),
      carriedOver,
      totalInput,
      adjustedOutput,
      totalDeductions,
      adjustedDeductions,
      allowableInput,
      netVat,
      credits,
      taxPayable,
      excessToCarry,
      adjust,
    };
    if (cur.y === y && cur.q === q) break;
    carry = excessToCarry;
    cur = cur.q === 4 ? { y: cur.y + 1, q: 1 } : { y: cur.y, q: (cur.q + 1) as Quarter };
  }
  return result!;
}

/* ==================== 0619-E / 1601-EQ ==================== */

/**
 * The code and label for a rate, as older bills (no ATC stored) are read:
 * the ATC table's code for that rate and payee (lib/atc.ts legacyAtc).
 */
export function atcFor(rate: number, payee: PayeeType = "corporation"): { code: string; label: string } {
  const a = legacyAtc(rate, payee);
  return a ? { code: a.code, label: a.description } : { code: "—", label: `Expanded withholding (${Math.round(rate * 10000) / 100}%)` };
}

/** One bill's EWT under one ATC. A bill with lines under two codes gives two rows. */
export type EwtRow = { date: string; ref: string; payee: string; tin: string; rate: number; atc: string; label: string; base: number; tax: number; supplierId?: string };

export function ewtRows(from: string, to: string): EwtRow[] {
  const suppliers = loadSuppliers();
  const byId = new Map(suppliers.map((s) => [s.id, s]));
  const byTin = new Map(suppliers.filter((s) => s.tin).map((s) => [s.tin.replace(/\D/g, ""), s]));
  const payeeType = (e: Expense): PayeeType => (byId.get(e.supplierId) ?? byTin.get((e.supplierTin ?? "").replace(/\D/g, "")))?.payeeType ?? "corporation";
  const table = loadAtcTable();
  // A purchase return (T50) reverses its EWT in its own month: negative rows under the same ATC.
  return [...loadPostedExpenses().map((e) => ({ e, sign: 1 })), ...loadPostedReturns().map((e) => ({ e, sign: -1 }))]
    .filter(({ e }) => !e.opening)
    .filter(({ e }) => e.date >= from && e.date <= to)
    .flatMap(({ e, sign }) => ewtGroups(e, payeeType(e), table).map((g): EwtRow => ({ date: e.date, ref: e.number, payee: e.supplierName, tin: e.supplierTin, supplierId: e.supplierId, rate: g.rate, atc: g.atc, label: g.label, base: round2(sign * g.base), tax: round2(sign * g.tax) })))
    .sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

const groupBy = <T, K extends string>(rows: T[], key: (r: T) => K) => {
  const m = new Map<K, T[]>();
  for (const r of rows) m.set(key(r), [...(m.get(key(r)) ?? []), r]);
  return m;
};

export type EwtByAtc = { atc: string; label: string; rate: number; base: number; tax: number; count: number };

export function ewtByAtc(rows: EwtRow[]): EwtByAtc[] {
  return [...groupBy(rows, (r) => `${r.atc}|${r.rate}`).values()].map((g) => ({
    atc: g[0].atc,
    label: g[0].label,
    rate: g[0].rate,
    base: round2(g.reduce((s, r) => s + r.base, 0)),
    tax: round2(g.reduce((s, r) => s + r.tax, 0)),
    count: g.length,
  })).sort((a, b) => a.rate - b.rate);
}

export function ewtMonthly(y: number, m: number) {
  const r = monthRange(y, m);
  const rows = ewtRows(r.from, r.to);
  return { ...r, rows, byAtc: ewtByAtc(rows), total: round2(rows.reduce((s, x) => s + x.tax, 0)), due: due.ewtMonthly(y, m) };
}

/*
 * 2551Q — quarterly percentage tax (NIRC §116), for a business that isn't
 * VAT-registered. The base is gross sales or receipts for the quarter: posted
 * invoices and sales receipts at their invoice total, POS Z-readings (all
 * sales classes, plus any VAT shown), less posted credit memos — all by
 * document date within the accounting quarter. The rate is the profile's
 * (3% unless changed). Tax credits — 2307s received, prior payments — are
 * typed on the page.
 *
 * vatOnPurchasesNotClaimable is not on the form: it's the VAT charged by VAT
 * suppliers that the business carries as cost (lib/expenses.ts vatClaimable),
 * shown on the worksheet as a check.
 */
/** What the owner types on the 2551Q: tax credits and penalties. One record per quarter. */
export type PtAdjust = TaxRec & {
  withheld?: number; // 15 — creditable percentage tax withheld (BIR 2307)
  previouslyPaid?: number; // 16 — paid on the return being amended
  otherCredits?: number; // 17
  surcharge?: number;
  interest?: number;
  compromise?: number;
};
export const ptAdjustId = (y: number, q: Quarter) => `2551q-${y}-Q${q}`;

export type PercentageReturn = {
  year: number;
  quarter: Quarter;
  from: string;
  to: string;
  due: string;
  invoiceSales: number;
  posSales: number;
  credits: number;
  grossSales: number;
  rate: number;
  taxDue: number; // 14
  vatOnPurchasesNotClaimable: number;
  adjust?: PtAdjust;
  totalCredits: number; // 18 — items 15 to 17
  stillPayable: number; // 19 — 14 less 18 (negative: overpayment)
  totalPenalties: number; // 23
  totalPayable: number; // 24 — 19 plus 23
};

export function pt2551q(y: number, q: Quarter): PercentageReturn {
  const r = fiscalQuarterRange(y, q);
  let invoiceSales = 0;
  for (const i of loadLiveInvoices()) if (!i.opening && inRange(i.invoiceDate, r)) invoiceSales += invoiceTotals(i).total;
  let posSales = 0;
  for (const z of loadPosSales()) if (inRange(z.date, r)) posSales += z.vatable + z.exempt + z.zeroRated + z.vat;
  let credits = 0;
  for (const cm of loadPostedCredits()) if (inRange(cm.invoiceDate, r)) credits += invoiceTotals(cm).total;
  let vatOnPurchasesNotClaimable = 0;
  for (const e of loadPostedExpenses()) if (!e.opening && inRange(e.date, r)) vatOnPurchasesNotClaimable += expenseTotals(e).costVat;
  for (const e of loadPostedReturns()) if (inRange(e.date, r)) vatOnPurchasesNotClaimable -= expenseTotals(e).costVat;
  const grossSales = round2(invoiceSales + posSales - credits);
  const rate = percentageTaxRate(undefined, r.to);
  const taxDue = round2(Math.max(0, grossSales) * rate);
  const adjust = getTax<PtAdjust>(ptAdjustId(y, q));
  const n = (v?: number) => Number(v) || 0;
  const totalCredits = round2(n(adjust?.withheld) + n(adjust?.previouslyPaid) + n(adjust?.otherCredits));
  const stillPayable = round2(taxDue - totalCredits);
  const totalPenalties = round2(n(adjust?.surcharge) + n(adjust?.interest) + n(adjust?.compromise));
  return {
    year: y,
    quarter: q,
    from: r.from,
    to: r.to,
    due: due.percentageQuarterly(y, q),
    invoiceSales: round2(invoiceSales),
    posSales: round2(posSales),
    credits: round2(credits),
    grossSales,
    rate,
    taxDue,
    vatOnPurchasesNotClaimable: round2(vatOnPurchasesNotClaimable),
    adjust,
    totalCredits,
    stillPayable,
    totalPenalties,
    totalPayable: round2(stillPayable + totalPenalties),
  };
}

export type QapRow = { tin: string; payee: string; atc: string; rate: number; base: number; tax: number };

export function ewtQuarterly(y: number, q: Quarter) {
  const r = quarterRange(y, q);
  const rows = ewtRows(r.from, r.to);
  const months = quarterMonths(q).map((m) => {
    const mr = monthRange(y, m);
    const t = rows.filter((x) => x.date >= mr.from && x.date <= mr.to).reduce((s, x) => s + x.tax, 0);
    // What was paid on that month's 0619-E, when a payment is recorded (lib/tax-payments.ts); else the tax withheld.
    const paid = paidOn("0619-E", y, m);
    return { m, name: MONTHS[m - 1], total: round2(t), remitted: paid ?? round2(t), remittedFrom: paid === null ? ("bills" as const) : ("payments" as const) };
  });
  const qap: QapRow[] = [...groupBy(rows, (x) => `${x.tin}|${x.payee.toLowerCase()}|${x.atc}|${x.rate}`).values()]
    .map((g) => ({ tin: g[0].tin, payee: g[0].payee, atc: g[0].atc, rate: g[0].rate, base: round2(g.reduce((s, x) => s + x.base, 0)), tax: round2(g.reduce((s, x) => s + x.tax, 0)) }))
    .sort((a, b) => a.payee.localeCompare(b.payee));
  return { ...r, rows, months, byAtc: ewtByAtc(rows), qap, total: round2(rows.reduce((s, x) => s + x.tax, 0)), due: due.ewtQuarterly(y, q) };
}

/* ==================== 1601-C ==================== */

export type CompMonth = TaxRec & {
  year: number;
  month: number;
  employees: number;
  gross: number; // total compensation for the month
  statutory: number; // 19 — SSS / GSIS / PhilHealth / Pag-IBIG employee shares, union dues
  thirteenth: number; // 17 — 13th month pay and other benefits (non-taxable up to the cap)
  deMinimis: number; // 18
  otherNonTaxable: number; // 20 — other non-taxable compensation
  taxWithheld: number; // 25 — tax actually withheld from the payroll
  adjustments: number; // 26 — previous months' over/under-remittance (+/−)
  /* The form's finer lines; older months have none. */
  mweBasic?: number; // 15 — statutory minimum wage of minimum wage earners
  mweOther?: number; // 16 — holiday, overtime, night shift differential and hazard pay of MWEs
  notSubject?: number; // 23 — taxable compensation not subject to withholding (employees receiving ₱250,000 and below for the year)
  otherRemittances?: number; // 29 — other remittances already made for the month
  remarks?: string;
};
export const compId = (y: number, m: number) => `1601c-${y}-${pad2(m)}`;
/** 13th month pay and other benefits are exempt up to this amount a year (TRAIN). */
export const THIRTEENTH_CAP = 90_000;

export function compMonth(y: number, m: number): CompMonth {
  return (
    getTax<CompMonth>(compId(y, m)) ?? {
      id: compId(y, m),
      year: y,
      month: m,
      employees: 0,
      gross: 0,
      statutory: 0,
      thirteenth: 0,
      deMinimis: 0,
      otherNonTaxable: 0,
      taxWithheld: 0,
      adjustments: 0,
    }
  );
}

/** The month laid out as the form's Part II, items 14–36. */
export function compReturn(c: CompMonth) {
  const i: Record<string, number> = {};
  i["14"] = round2(c.gross);
  i["15"] = round2(c.mweBasic ?? 0);
  i["16"] = round2(c.mweOther ?? 0);
  i["17"] = round2(Math.min(c.thirteenth, THIRTEENTH_CAP));
  i["18"] = round2(c.deMinimis);
  i["19"] = round2(c.statutory);
  i["20"] = round2(c.otherNonTaxable);
  i["21"] = round2(i["15"] + i["16"] + i["17"] + i["18"] + i["19"] + i["20"]);
  i["22"] = round2(Math.max(0, i["14"] - i["21"]));
  i["23"] = round2(c.notSubject ?? 0);
  i["24"] = round2(Math.max(0, i["22"] - i["23"]));
  i["25"] = round2(c.taxWithheld);
  i["26"] = round2(c.adjustments);
  i["27"] = round2(i["25"] + i["26"]);
  i["28"] = 0; // tax remitted in a return previously filed — amended returns only
  i["29"] = round2(c.otherRemittances ?? 0);
  i["30"] = round2(i["28"] + i["29"]);
  i["31"] = round2(i["27"] - i["30"]);
  i["32"] = 0; i["33"] = 0; i["34"] = 0; i["35"] = 0; // penalties are not computed here
  i["36"] = i["31"];
  return { items: i, nonTaxable: i["21"], taxable: i["22"], netTaxable: i["24"], remit: i["31"], due: due.compensationMonthly(c.year, c.month) };
}

/* ==================== 1702Q ==================== */

/** Choices that hold for the whole taxable year. */
export type ItSettings = TaxRec & {
  method?: "itemized" | "osd";
  /** 25% regular; 20% for a domestic corporation with taxable income ≤ ₱5M and total assets ≤ ₱100M (CREATE). */
  rate?: 0.2 | 0.25;
  /** Minimum corporate income tax applies from the fourth taxable year after the start of operations. */
  mcit?: boolean;
  priorYearExcess?: number; // 43A — prior year's excess credits carried in
  excessMcit?: number; // 43D — excess MCIT from prior years applied this year
  /** 1701Q item 7 — a sole proprietor's business, or the practice of a profession (decides the ATC). */
  filerType?: "single" | "professional";
};
export const itSettingsId = (y: number) => `1702q-${y}`;

/** Per-quarter figures the books cannot know. */
export type ItQuarterAdjust = TaxRec & {
  priorPaidOverride?: number; // 43B/C — what was actually paid on earlier quarters this year, if not the computed figure
  amendedPaid?: number; // 43G — tax paid in a return previously filed for this quarter
  otherCredits?: number; // 43H
};
export const itQuarterId = (y: number, q: number) => `1702q-${y}-Q${q}`;

export type ItFigures = {
  grossSales: number; // 30
  returns: number; // 31 — the contra-revenue accounts (discounts, returns)
  netSales: number; // 32
  cos: number; // 33
  grossOps: number; // 34
  otherIncome: number; // 35 — other operating and finance income
  totalGross: number; // 36
  itemized: number; // operating expenses + finance costs, what an itemized 37 would be
};

/** The income statement recast into the return's lines for one date range. */
export function itFigures(from: string, to: string): ItFigures {
  const s = incomeStatement(from, to);
  // Revenue on the statement is already net of the contra accounts; the form
  // wants gross and the deduction shown apart, so split the Revenue line item.
  const rev = lineItemLedger("revenue", from, to, "movement");
  const returns = round2(rev.accounts.reduce((t, a) => t + (a.movement < 0 ? -a.movement : 0), 0));
  const netSales = s.totalRevenue;
  const grossSales = round2(netSales + returns);
  const grossOps = round2(netSales - s.totalCOS);
  const otherIncome = round2(s.otherOperatingIncome + s.financeIncome);
  const totalGross = round2(grossOps + otherIncome);
  const itemized = round2(s.distributionCosts + s.adminExpenses + s.otherOpex + s.financeCosts);
  return { grossSales, returns, netSales, cos: s.totalCOS, grossOps, otherIncome, totalGross, itemized };
}

export const MCIT_RATE = 0.02;
export const OSD_RATE = 0.4;

export type ItReturn = {
  year: number;
  quarter: 1 | 2 | 3;
  from: string; // 1 January
  to: string; // quarter end
  due: string;
  settings: ItSettings;
  adjust: ItQuarterAdjust;
  thisQ: ItFigures;
  ytd: ItFigures;
  deductions: number; // 37
  taxable: number; // 38
  rate: number; // 39
  rcit: number; // 40
  mcit: number; // 41
  taxDue: number; // 42
  credits: { priorYearExcess: number; priorPaid: number; priorPaidComputed: number; excessMcit: number; cwtPrior: number; cwtThis: number; amendedPaid: number; otherCredits: number; total: number };
  payable: number; // 44 — negative is an overpayment
};

export function itSettings(y: number): ItSettings {
  return getTax<ItSettings>(itSettingsId(y)) ?? { id: itSettingsId(y), method: "itemized", rate: 0.25, mcit: false };
}

const plusDays = (isoDate: string, days: number) => {
  const d = new Date(isoDate + "T00:00:00");
  d.setDate(d.getDate() + days);
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
};

/**
 * The 1702Q for a quarter. Everything is cumulative for the year to date —
 * that is how the form works — with the earlier quarters' computed tax
 * credited back, unless the owner overrides it with what was actually paid.
 */
export function incomeTaxReturn(y: number, q: 1 | 2 | 3): ItReturn {
  const settings = itSettings(y);
  const adjust = getTax<ItQuarterAdjust>(itQuarterId(y, q)) ?? { id: itQuarterId(y, q) };
  const qr = fiscalQuarterRange(y, q);
  const from = fiscalYearRange(y).from;
  const ytd = itFigures(from, qr.to);
  const thisQ = itFigures(qr.from, qr.to);
  const method = settings.method ?? "itemized";
  const rate = settings.rate ?? 0.25;
  const deductions = method === "osd" ? round2(ytd.totalGross * OSD_RATE) : ytd.itemized;
  const taxable = Math.max(0, round2(ytd.totalGross - deductions));
  const rcit = round2(taxable * rate);
  const mcit = settings.mcit ? round2(Math.max(0, ytd.totalGross) * MCIT_RATE) : 0;
  const taxDue = Math.max(rcit, mcit);

  // Earlier quarters this year, as this same computation would have shown them.
  let priorPaidComputed = 0;
  for (let k = 1; k < q; k++) priorPaidComputed += Math.max(0, incomeTaxReturn(y, k as 1 | 2 | 3).payable);
  priorPaidComputed = round2(priorPaidComputed);
  const priorPaid = adjust.priorPaidOverride ?? priorPaidComputed;

  const invoices = loadLiveInvoices();
  const prevEnd = q === 1 ? "" : fiscalQuarterRange(y, (q - 1) as Quarter).to;
  const cwtPrior = q === 1 ? 0 : totalWithholding(withholdingRows(invoices, from, prevEnd));
  const cwtThis = totalWithholding(withholdingRows(invoices, qr.from, qr.to));

  const credits = {
    priorYearExcess: settings.priorYearExcess ?? 0,
    priorPaid,
    priorPaidComputed,
    excessMcit: settings.excessMcit ?? 0,
    cwtPrior,
    cwtThis,
    amendedPaid: adjust.amendedPaid ?? 0,
    otherCredits: adjust.otherCredits ?? 0,
    total: 0,
  };
  credits.total = round2(credits.priorYearExcess + credits.priorPaid + credits.excessMcit + credits.cwtPrior + credits.cwtThis + credits.amendedPaid + credits.otherCredits);
  const payable = round2(taxDue - credits.total);

  return { year: y, quarter: q, from, to: qr.to, due: plusDays(qr.to, 60), settings, adjust, thisQ, ytd, deductions, taxable, rate, rcit, mcit, taxDue, credits, payable };
}

/* ==================== 1701Q (sole proprietors, T44) ==================== */

/** Graduated income tax rates for individuals from 2023 (TRAIN, NIRC §24(A)(2)(a)): [over, base tax, rate on the excess]. */
export const GRADUATED_2023: [number, number, number][] = [
  [8_000_000, 2_202_500, 0.35],
  [2_000_000, 402_500, 0.3],
  [800_000, 102_500, 0.25],
  [400_000, 22_500, 0.2],
  [250_000, 0, 0.15],
];
export function graduatedTax(taxable: number): number {
  for (const [over, base, rate] of GRADUATED_2023) if (taxable > over) return round2(base + (taxable - over) * rate);
  return 0;
}
export const EIGHT_PERCENT = 0.08;
export const EIGHT_EXEMPT = 250_000;

/** Settings the books can't know: OSD or itemized for a graduated-rate filer. Same record shape as the 1702Q's. */
export const indSettingsId = (y: number) => `1701q-${y}`;
export const indQuarterId = (y: number, q: number) => `1701q-${y}-Q${q}`;
export type IndQuarterAdjust = TaxRec & { priorPaidOverride?: number; otherCredits?: number };

export type IndividualReturn = {
  year: number;
  quarter: 1 | 2 | 3;
  from: string;
  to: string;
  due: string;
  regime: "graduated" | "eight";
  method: "itemized" | "osd";
  ytd: ItFigures;
  thisQ: ItFigures;
  /** Gross sales/receipts net of returns, plus other non-operating income: the 8% base before the ₱250,000. */
  grossReceipts: number;
  deductions: number;
  taxable: number;
  taxDue: number;
  credits: { priorPaid: number; priorPaidComputed: number; cwtPrior: number; cwtThis: number; otherCredits: number; total: number };
  payable: number;
};

/**
 * The 1701Q for a quarter (calendar year; individuals don't use a fiscal
 * year). Cumulative for the year to date, like the form:
 *   8%         8% × (gross sales/receipts + other income − ₱250,000), in lieu of
 *              graduated income tax and percentage tax
 *   graduated  the TRAIN table on taxable income — gross income less itemized
 *              deductions, or less the 40% OSD on gross sales/receipts
 * less the earlier quarters' tax and the 2307s received.
 */
export function individualReturn(y: number, q: 1 | 2 | 3, regime: "graduated" | "eight"): IndividualReturn {
  const settings = getTax<ItSettings>(indSettingsId(y)) ?? ({ id: indSettingsId(y), method: "itemized" } as ItSettings);
  const adjust = getTax<IndQuarterAdjust>(indQuarterId(y, q)) ?? { id: indQuarterId(y, q) };
  const from = iso(y, 1, 1);
  const to = iso(y, q * 3, lastDay(y, q * 3));
  const ytd = itFigures(from, to);
  const thisQ = itFigures(iso(y, q * 3 - 2, 1), to);
  const method = settings.method === "osd" ? "osd" : "itemized";
  const grossReceipts = round2(ytd.netSales + ytd.otherIncome);
  let deductions = 0;
  let taxable = 0;
  let taxDue = 0;
  if (regime === "eight") {
    taxable = Math.max(0, round2(grossReceipts - EIGHT_EXEMPT));
    taxDue = round2(taxable * EIGHT_PERCENT);
  } else {
    // OSD for an individual is 40% of gross sales/receipts, in place of cost of sales and every other deduction.
    deductions = method === "osd" ? round2(ytd.netSales * OSD_RATE) : round2(ytd.cos + ytd.itemized);
    taxable = Math.max(0, round2(grossReceipts - deductions));
    taxDue = graduatedTax(taxable);
  }
  let priorPaidComputed = 0;
  for (let k = 1; k < q; k++) priorPaidComputed += Math.max(0, individualReturn(y, k as 1 | 2 | 3, regime).payable);
  priorPaidComputed = round2(priorPaidComputed);
  const priorPaid = adjust.priorPaidOverride ?? priorPaidComputed;
  const invoices = loadLiveInvoices();
  const prevEnd = q === 1 ? "" : iso(y, (q - 1) * 3, lastDay(y, (q - 1) * 3));
  const cwtPrior = q === 1 ? 0 : totalWithholding(withholdingRows(invoices, from, prevEnd));
  const cwtThis = totalWithholding(withholdingRows(invoices, iso(y, q * 3 - 2, 1), to));
  const otherCredits = round2(Number(adjust.otherCredits) || 0);
  const total = round2(priorPaid + cwtPrior + cwtThis + otherCredits);
  const due = [iso(y, 5, 15), iso(y, 8, 15), iso(y, 11, 15)][q - 1];
  return { year: y, quarter: q, from, to, due, regime, method, ytd, thisQ, grossReceipts, deductions, taxable, taxDue, credits: { priorPaid, priorPaidComputed, cwtPrior, cwtThis, otherCredits, total }, payable: round2(taxDue - total) };
}

/** The worksheet's figures, numbered as on screen (lib/filing.ts snapshots them). */
export function individualFigures(r: IndividualReturn): Record<string, number> {
  return { "1": r.ytd.netSales, "2": r.ytd.otherIncome, "3": r.grossReceipts, "4": r.deductions, "5": r.taxable, "6": r.taxDue, "7": r.credits.priorPaid, "8": r.credits.cwtPrior, "9": r.credits.cwtThis, "10": r.credits.otherCredits, "11": r.credits.total, "12": r.payable };
}
