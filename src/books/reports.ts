// Copied from the web app (src/lib/reports.ts) by scripts/sync-books.mjs — edit it there, not here.
import { legacyAtc, loadAtcTable } from "@/books/atc";
import { loadSuppliers } from "@/books/suppliers";
import { type TaxPayment, periodLabel as taxPeriodLabel } from "@/books/tax-payments";
import { isPosted, stateOf } from "@/books/record-state";
import { Invoice, addDays, invoiceBalance, invoicePayments, invoiceTotals, paymentApplied, lineAmounts as invoiceLineAmounts } from "@/books/invoices";
import { Expense, ewtAmount, ewtGroups, expenseBalance, expenseTotals, netPayable, vatClaimable, lineAmounts as expenseLineAmounts } from "@/books/expenses";
import { TENDER_LABEL, invoiceRange, loadPosSales, posTotals } from "@/books/pos";
import { loadPostedEntries } from "@/books/journal";
import { fiscalQuarterOf, fiscalQuarterRange, fiscalYearOf, fiscalYearRange } from "@/books/fiscal";

export { peso } from "@/books/money";

/** One line in a cash book: what came in / went out and its tax split. */
export type CashRow = {
  date: string;
  ref: string;
  party: string; // received from / paid to
  particulars: string;
  account: string; // cash/bank account the money moved through
  cash: number; // cash actually received
  withheld: number; // creditable withholding tax on this receipt
  net: number; // net of VAT
  vat: number; // input or output VAT
  /** A BIR return paid (Cash Disbursements Journal only): the tax payable settled. */
  taxPaid?: number;
};

const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Today in local time — toISOString() is UTC and lands a day early in PH time. */
export const todayISO = () => {
  const d = new Date();
  return iso(d.getFullYear(), d.getMonth() + 1, d.getDate());
};

export type PresetKey = "this-month" | "this-quarter" | "ytd" | "last-month" | "last-quarter" | "last-year" | "all" | "custom";

/**
 * Report presets. Years and quarters follow the company's accounting period
 * (Settings › Accounting), so on a fiscal year "Year to date" starts on the
 * first day of the fiscal year and quarters are fiscal quarters.
 */
export function presetRange(key: PresetKey): { from: string; to: string } | null {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const today = iso(y, m, now.getDate());
  switch (key) {
    case "this-month":
      return { from: iso(y, m, 1), to: today };
    case "this-quarter": {
      const { fy, q } = fiscalQuarterOf(today);
      return { from: fiscalQuarterRange(fy, q).from, to: today };
    }
    case "ytd":
      return { from: fiscalYearRange(fiscalYearOf(today)).from, to: today };
    case "last-month": {
      const lm = m === 1 ? 12 : m - 1;
      const ly = m === 1 ? y - 1 : y;
      return { from: iso(ly, lm, 1), to: iso(ly, lm, new Date(ly, lm, 0).getDate()) };
    }
    case "last-quarter": {
      const { fy, q } = fiscalQuarterOf(today);
      return q === 1 ? fiscalQuarterRange(fy - 1, 4) : fiscalQuarterRange(fy, q - 1);
    }
    case "last-year":
      return fiscalYearRange(fiscalYearOf(today) - 1);
    case "all":
      return { from: "", to: today };
    case "custom":
      return null;
  }
}

/** The shared preset list for report toolbars. */
export const REPORT_PRESETS: { value: PresetKey; label: string }[] = [
  { value: "this-month", label: "This month" },
  { value: "this-quarter", label: "This quarter" },
  { value: "ytd", label: "Year to date" },
  { value: "last-month", label: "Last month" },
  { value: "last-quarter", label: "Last quarter" },
  { value: "last-year", label: "Last year" },
  { value: "all", label: "All dates" },
  { value: "custom", label: "Custom" },
];

/* ---- Comparison periods (Compare to: PY / PP / custom, QB-style) ---- */

export type CompareState = {
  py: boolean;
  pp: boolean;
  cp: boolean;
  cpFrom: string;
  cpTo: string;
  pctRow: boolean;
  pctCol: boolean;
};

export const EMPTY_COMPARE: CompareState = { py: false, pp: false, cp: false, cpFrom: "", cpTo: "", pctRow: false, pctCol: false };

export type ComparePeriod = { key: "cur" | "py" | "pp" | "cp"; label: string; from: string; to: string };

/** Same date one or more years back, clamping Feb 29 and friends. */
const shiftYear = (isoDate: string, delta: number) => {
  if (!isoDate) return "";
  const [y, m, d] = isoDate.split("-").map(Number);
  return iso(y + delta, m, Math.min(d, new Date(y + delta, m, 0).getDate()));
};

/** The current period plus every comparison period the user switched on. */
export function comparePeriods(from: string, to: string, c?: CompareState): ComparePeriod[] {
  const out: ComparePeriod[] = [{ key: "cur", label: "Current", from, to }];
  if (!c) return out;
  if (c.py) out.push({ key: "py", label: "PY", from: shiftYear(from, -1), to: shiftYear(to, -1) });
  if (c.pp) {
    if (from) {
      // The immediately preceding window of the same length.
      const ppTo = addDays(from, -1);
      out.push({ key: "pp", label: "PP", from: addDays(ppTo, -daysBetween(from, to)), to: ppTo });
    } else {
      out.push({ key: "pp", label: "PP", from: "", to: shiftYear(to, -1) });
    }
  }
  if (c.cp && c.cpTo) out.push({ key: "cp", label: "CP", from: c.cpFrom, to: c.cpTo });
  return out;
}

export const fmtLong = (isoDate: string) => {
  if (!isoDate) return "the beginning";
  const [y, m, d] = isoDate.split("-").map(Number);
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return `${MONTHS[m - 1]} ${d}, ${y}`;
};

const inRange = (date: string, from: string, to: string) => (!from || date >= from) && (!to || date <= to);
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** Collections — every receipt becomes a cash-receipt row on its own date. */
export function cashReceiptRows(invoices: Invoice[], from: string, to: string): CashRow[] {
  const rows: CashRow[] = [];
  for (const inv of invoices) {
    const t = invoiceTotals(inv);
    for (const p of (inv.payments ?? []).filter(isPosted)) {
      if (!inRange(p.date, from, to)) continue;
      // A deposit applied to the invoice moves no cash: the deposit was the receipt (below).
      if (p.method === "Customer deposit") continue;
      // Split net/VAT in proportion to the amount this receipt applied to the invoice.
      const applied = paymentApplied(p);
      const frac = t.total ? applied / t.total : 0;
      rows.push({
        date: p.date,
        ref: inv.number,
        party: inv.customerName,
        particulars: "Collection of " + inv.number,
        account: p.accountName || "—",
        cash: Number(p.amount) || 0,
        withheld: Number(p.taxWithheld) || 0,
        net: r2(t.subtotal * frac),
        vat: r2(t.vat * frac),
      });
    }
  }
  // Customer deposits received (lib/deposits.ts): cash in, not yet a sale.
  for (const e of loadPostedEntries()) {
    if (!e.depositFor || !inRange(e.date, from, to)) continue;
    const cashLine = e.lines.find((l) => (Number(l.debit) || 0) > 0);
    rows.push({ date: e.date, ref: e.number, party: e.depositFor.customerName, particulars: "Deposit received", account: cashLine?.accountName || "—", cash: r2(Number(cashLine?.debit) || 0), withheld: 0, net: 0, vat: 0 });
  }
  // POS Z-readings: one receipt line per tender type. The sales split is
  // apportioned to each tender by its share of what was taken in.
  for (const z of loadPosSales()) {
    if (!inRange(z.date, from, to)) continue;
    const t = posTotals(z);
    for (const td of z.tenders) {
      const cash = Number(td.amount) || 0;
      if (cash <= 0) continue;
      const frac = t.tendered ? cash / t.tendered : 0;
      rows.push({
        date: z.date,
        ref: z.number,
        party: `POS ${z.machine}`,
        particulars: `Z-reading sales${invoiceRange(z) ? ` (${invoiceRange(z)})` : ""} — ${TENDER_LABEL[td.method]}`,
        account: td.accountName || "—",
        cash,
        withheld: 0,
        net: r2(t.netSales * frac),
        vat: r2(z.vat * frac),
      });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

/** Disbursements — every bill payment, and every BIR tax payment (lib/tax-payments.ts), becomes a cash-disbursement row on its own date. */
export function cashDisbursementRows(expenses: Expense[], from: string, to: string, taxPayments: TaxPayment[] = []): CashRow[] {
  const rows: CashRow[] = [];
  for (const p of taxPayments) {
    if (!inRange(p.date, from, to)) continue;
    const amt = Number(p.amount) || 0;
    rows.push({ date: p.date, ref: p.reference ? `${p.form} ${p.reference}` : p.form, party: "Bureau of Internal Revenue", particulars: `BIR ${p.form} — ${taxPeriodLabel(p)}`, account: p.accountName || "—", cash: amt, withheld: 0, net: 0, vat: 0, taxPaid: amt });
  }
  for (const exp of expenses) {
    const t = expenseTotals(exp);
    for (const p of (exp.payments ?? []).filter(isPosted)) {
      if (!inRange(p.date, from, to)) continue;
      const applied = paymentApplied(p);
      const frac = t.total ? applied / t.total : 0;
      rows.push({
        date: p.date,
        ref: exp.number,
        party: exp.supplierName,
        particulars: "Payment of " + exp.number,
        account: p.accountName || "—",
        cash: Number(p.amount) || 0,
        withheld: Number(p.taxWithheld) || 0,
        net: r2((t.subtotal + t.costVat) * frac),
        vat: r2(t.inputVat * frac),
      });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

export function totalCashRows(rows: CashRow[]) {
  return rows.reduce(
    (acc, r) => ({ cash: acc.cash + r.cash, withheld: acc.withheld + r.withheld, net: acc.net + r.net, vat: acc.vat + r.vat, taxPaid: acc.taxPaid + (r.taxPaid ?? 0) }),
    { cash: 0, withheld: 0, net: 0, vat: 0, taxPaid: 0 }
  );
}

/*
 * ---- Sales Journal and Purchase Journal ----
 *
 * The two other special journals. Where the cash books answer "what money
 * moved, and when", these answer "what was sold / bought on account, and
 * when" — the transaction at its own date, regardless of when (or whether)
 * it has been settled:
 *
 *   Sales Journal      = the invoice, at invoice date    (DR AR / CR Sales, Output VAT)
 *   Cash Receipts      = the collection, at receipt date (DR Cash, CWT / CR AR)
 *   Purchase Journal   = the bill, at bill date          (DR Expense, Input VAT / CR AP, EWT payable)
 *   Cash Disbursements = the payment, at payment date    (DR AP / CR Cash)
 *
 * So an invoice paid in a later month appears in the Sales Journal in the
 * month it was issued and in the Cash Receipts Journal in the month it was
 * collected — different books, different dates, never the same line twice.
 * Columns follow the BIR columnar form: sales/purchases split by VAT class,
 * then the VAT itself, then the total that hits AR / AP.
 */

/** One credit sale — an invoice at its issue date — split by VAT class. */
export type SalesJournalRow = {
  date: string;
  ref: string;
  customer: string;
  tin: string;
  vatable: number; // VATable sales, net of VAT
  exempt: number; // VAT-exempt sales
  zeroRated: number; // zero-rated sales
  outputVat: number;
  total: number; // gross — what was charged to Accounts Receivable
};

export function salesJournalRows(invoices: Invoice[], from: string, to: string): SalesJournalRow[] {
  const rows: SalesJournalRow[] = [];
  for (const inv of invoices) {
    if (!inRange(inv.invoiceDate, from, to)) continue;
    const t = invoiceTotals(inv);
    if (t.total <= 0) continue; // an empty invoice posts nothing to the ledger either
    let vatable = 0;
    let exempt = 0;
    let zeroRated = 0;
    for (const l of inv.lines) {
      const net = invoiceLineAmounts(l, inv.amountsAre).net;
      if (l.vat === "vatable") vatable += net;
      else if (l.vat === "zero") zeroRated += net;
      else exempt += net;
    }
    rows.push({
      date: inv.invoiceDate,
      ref: inv.number,
      customer: inv.customerName || "Walk-in",
      tin: inv.customerTin,
      vatable: r2(vatable),
      exempt: r2(exempt),
      zeroRated: r2(zeroRated),
      outputVat: t.vat,
      total: t.total,
    });
  }
  // POS Z-readings belong in the sales book too (it is the VAT book): the
  // reading's sales by class at gross, before discounts and returns, which
  // post as contra-revenue in the ledger.
  for (const z of loadPosSales()) {
    if (!inRange(z.date, from, to)) continue;
    const t = posTotals(z);
    if (t.gross <= 0) continue;
    rows.push({
      date: z.date,
      ref: z.number,
      customer: `POS ${z.machine} · Z-reading${invoiceRange(z) ? ` · ${invoiceRange(z)}` : ""}`,
      tin: "",
      vatable: r2(z.vatable),
      exempt: r2(z.exempt),
      zeroRated: r2(z.zeroRated),
      outputVat: r2(z.vat),
      total: t.gross,
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

export function totalSalesJournal(rows: SalesJournalRow[]) {
  const t = rows.reduce(
    (acc, r) => ({
      vatable: acc.vatable + r.vatable,
      exempt: acc.exempt + r.exempt,
      zeroRated: acc.zeroRated + r.zeroRated,
      outputVat: acc.outputVat + r.outputVat,
      total: acc.total + r.total,
    }),
    { vatable: 0, exempt: 0, zeroRated: 0, outputVat: 0, total: 0 }
  );
  return { vatable: r2(t.vatable), exempt: r2(t.exempt), zeroRated: r2(t.zeroRated), outputVat: r2(t.outputVat), total: r2(t.total) };
}

/**
 * One credit purchase — a bill at its own date — split by VAT class. EWT is
 * shown here, not only in the cash book, because this app accrues it at the
 * bill (see ewtAmount): the payable credited is already net of it.
 */
export type PurchaseJournalRow = {
  date: string;
  ref: string;
  supplier: string;
  tin: string;
  vatable: number;
  exempt: number;
  zeroRated: number;
  inputVat: number;
  ewt: number; // expanded withholding tax accrued at the bill
  payable: number; // credited to Accounts Payable = gross less EWT
};

export function purchaseJournalRows(expenses: Expense[], from: string, to: string): PurchaseJournalRow[] {
  const rows: PurchaseJournalRow[] = [];
  for (const exp of expenses) {
    if (!inRange(exp.date, from, to)) continue;
    const t = expenseTotals(exp);
    if (t.total <= 0) continue;
    let vatable = 0;
    let exempt = 0;
    let zeroRated = 0;
    for (const l of exp.lines) {
      const a = expenseLineAmounts(l, exp.amountsAre);
      // VAT that can't be claimed (not VAT-registered) stays in the cost, so the line reads as a purchase with no input tax.
      if (l.vat === "vatable" && !vatClaimable(l)) exempt += r2(a.net + a.vat);
      else if (l.vat === "vatable") vatable += a.net;
      else if (l.vat === "zero") zeroRated += a.net;
      else exempt += a.net;
    }
    const ewt = ewtAmount(exp);
    rows.push({
      date: exp.date,
      ref: exp.number,
      supplier: exp.supplierName,
      tin: exp.supplierTin,
      vatable: r2(vatable),
      exempt: r2(exempt),
      zeroRated: r2(zeroRated),
      inputVat: t.inputVat,
      ewt,
      payable: r2(t.total - ewt),
    });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref, undefined, { numeric: true }));
}

export function totalPurchaseJournal(rows: PurchaseJournalRow[]) {
  const t = rows.reduce(
    (acc, r) => ({
      vatable: acc.vatable + r.vatable,
      exempt: acc.exempt + r.exempt,
      zeroRated: acc.zeroRated + r.zeroRated,
      inputVat: acc.inputVat + r.inputVat,
      ewt: acc.ewt + r.ewt,
      payable: acc.payable + r.payable,
    }),
    { vatable: 0, exempt: 0, zeroRated: 0, inputVat: 0, ewt: 0, payable: 0 }
  );
  return { vatable: r2(t.vatable), exempt: r2(t.exempt), zeroRated: r2(t.zeroRated), inputVat: r2(t.inputVat), ewt: r2(t.ewt), payable: r2(t.payable) };
}

/** One line in the Creditable Withholding Tax schedule (a BIR 2307 credit). */
export type WithholdingRow = {
  date: string;
  ref: string;
  party: string;
  /** The customer's TIN (from the invoice), for the SAWT. */
  tin: string;
  base: number; // income payment the tax was computed on
  rate: number; // 0 when entered as a custom amount
  amount: number; // CWT withheld — the tax-credit asset
  /** The customer's ATC on its 2307 (stored on the collection; older ones map from the rate). For the SAWT. */
  atc: string;
  /** The customer's 2307 is attached to the collection (T49): the credit is only claimable with it. */
  has2307?: boolean;
};

/** Every receipt that carried creditable withholding tax, within the period. */
export function withholdingRows(invoices: Invoice[], from: string, to: string): WithholdingRow[] {
  const rows: WithholdingRow[] = [];
  for (const inv of invoices) {
    for (const p of (inv.payments ?? []).filter(isPosted)) {
      if (!p.taxWithheld || p.taxWithheld <= 0) continue;
      if (!inRange(p.date, from, to)) continue;
      rows.push({
        date: p.date,
        ref: inv.number,
        party: inv.customerName,
        tin: inv.customerTin ?? "",
        base: p.withholdingRate ? r2(p.taxWithheld / p.withholdingRate) : 0,
        rate: p.withholdingRate ?? 0,
        amount: p.taxWithheld,
        atc: p.atc || legacyAtc(p.withholdingRate ?? 0, "corporation")?.code || "—",
        has2307: !!p.attachments?.some((a) => a.kind === "2307"),
      });
    }
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

export const totalWithholding = (rows: WithholdingRow[]) => r2(rows.reduce((s, r) => s + r.amount, 0));

/** One line in the Expanded Withholding Tax schedule (a BIR 2307 you issue a supplier). */
export type EwtRow = {
  date: string;
  ref: string;
  party: string;
  tin: string;
  base: number; // the income payment to the supplier the tax was computed on
  rate: number; // 0 when the amount was entered directly
  amount: number; // EWT withheld — money held for the BIR, a liability
  /** The ATC (a bill with lines under two codes gives a row for each). */
  atc: string;
};

/**
 * Every bill that withheld expanded withholding tax, within the period.
 *
 * Deliberately at the BILL date, not the payment date: EWT is accrued when the
 * liability arises and the supplier payable is booked net of it, whereas CWT
 * (withholdingRows above) is recognised only when the customer's payment lands.
 * That asymmetry is intentional — see the purchase journal note above.
 */
export function ewtRows(expenses: Expense[], from: string, to: string): EwtRow[] {
  const rows: EwtRow[] = [];
  const sups = loadSuppliers();
  const table = loadAtcTable();
  for (const exp of expenses) {
    if (!inRange(exp.date, from, to)) continue;
    const payee = sups.find((s) => s.id === exp.supplierId)?.payeeType;
    // A purchase return (T50) reverses its EWT: negative rows.
    const sign = exp.kind === "return" ? -1 : 1;
    for (const g of ewtGroups(exp, payee, table))
      rows.push({ date: exp.date, ref: exp.number, party: exp.supplierName, tin: exp.supplierTin ?? "", base: r2(sign * g.base), rate: g.rate, amount: r2(sign * g.tax), atc: g.atc });
  }
  return rows.sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
}

export const totalEwt = (rows: EwtRow[]) => r2(rows.reduce((s, r) => s + r.amount, 0));

/* ---- Accounts Receivable aging ---- */

export type AgingBuckets = { current: number; d1_30: number; d31_60: number; d61_90: number; d90plus: number; total: number };
export type AgingRow = AgingBuckets & { customer: string; count: number };

const daysBetween = (from: string, to: string) =>
  Math.round((new Date(to + "T00:00:00").getTime() - new Date(from + "T00:00:00").getTime()) / 86_400_000);

const emptyBuckets = (): AgingBuckets => ({ current: 0, d1_30: 0, d31_60: 0, d61_90: 0, d90plus: 0, total: 0 });

/** Place an outstanding balance into its aging bucket based on days past due. */
function addToBuckets(b: AgingBuckets, balance: number, overdueDays: number) {
  if (overdueDays <= 0) b.current += balance;
  else if (overdueDays <= 30) b.d1_30 += balance;
  else if (overdueDays <= 60) b.d31_60 += balance;
  else if (overdueDays <= 90) b.d61_90 += balance;
  else b.d90plus += balance;
  b.total += balance;
}

/** Outstanding receivables grouped by customer, aged as of `asOf` (yyyy-mm-dd). */
export function agingRows(invoices: Invoice[], asOf: string): AgingRow[] {
  const byCustomer = new Map<string, AgingRow>();
  for (const inv of invoices) {
    const bal = invoiceBalance(inv);
    if (bal <= 0.005) continue;
    const key = inv.customerName || "—";
    let row = byCustomer.get(key);
    if (!row) {
      row = { customer: key, count: 0, ...emptyBuckets() };
      byCustomer.set(key, row);
    }
    addToBuckets(row, r2(bal), daysBetween(inv.dueDate, asOf));
    row.count += 1;
  }
  return [...byCustomer.values()]
    .map((r) => ({
      ...r,
      current: r2(r.current),
      d1_30: r2(r.d1_30),
      d31_60: r2(r.d31_60),
      d61_90: r2(r.d61_90),
      d90plus: r2(r.d90plus),
      total: r2(r.total),
    }))
    .sort((a, b) => b.total - a.total || a.customer.localeCompare(b.customer));
}

export function agingTotals(rows: AgingRow[]): AgingBuckets {
  const t = emptyBuckets();
  for (const r of rows) {
    t.current += r.current;
    t.d1_30 += r.d1_30;
    t.d31_60 += r.d31_60;
    t.d61_90 += r.d61_90;
    t.d90plus += r.d90plus;
    t.total += r.total;
  }
  return {
    current: r2(t.current),
    d1_30: r2(t.d1_30),
    d31_60: r2(t.d31_60),
    d61_90: r2(t.d61_90),
    d90plus: r2(t.d90plus),
    total: r2(t.total),
  };
}

/* ---- AP aging and the AR/AP subsidiary ledgers (PRD AP-07, §7 control accounts, §8; T51) ---- */

/** Open bills by supplier, aged by due date (the AP twin of agingRows). */
export function apAgingRows(expenses: Expense[], asOf: string): AgingRow[] {
  const by = new Map<string, AgingRow>();
  for (const e of expenses) {
    const bal = expenseBalance(e);
    if (bal <= 0.005) continue;
    const key = e.supplierName || "—";
    let row = by.get(key);
    if (!row) by.set(key, (row = { customer: key, count: 0, ...emptyBuckets() }));
    addToBuckets(row, r2(bal), daysBetween(e.dueDate, asOf));
    row.count += 1;
  }
  return [...by.values()]
    .map((r) => ({ ...r, current: r2(r.current), d1_30: r2(r.d1_30), d31_60: r2(r.d31_60), d61_90: r2(r.d61_90), d90plus: r2(r.d90plus), total: r2(r.total) }))
    .sort((a, b) => b.total - a.total || a.customer.localeCompare(b.customer));
}

export type SubLine = { date: string; ref: string; memo: string; debit: number; credit: number; balance: number };
export type SubParty = { party: string; opening: number; lines: SubLine[]; closing: number };

/** Customer subsidiary ledger: invoices up, collections (cash + CWT) and credit memos down. */
export function arSubledger(sales: Invoice[], from: string, to: string): SubParty[] {
  const ev = new Map<string, { date: string; ref: string; memo: string; dr: number; cr: number }[]>();
  const add = (party: string, e: { date: string; ref: string; memo: string; dr: number; cr: number }) => ev.set(party, [...(ev.get(party) ?? []), e]);
  for (const i of sales) {
    if (stateOf(i) !== "posted" || i.kind === "receipt") continue;
    const who = i.customerName || "—";
    const total = invoiceTotals(i).total;
    if (i.kind === "credit") add(who, { date: i.invoiceDate, ref: i.number, memo: `Credit memo${i.appliesToNumber ? ` on ${i.appliesToNumber}` : ""}`, dr: 0, cr: total });
    else add(who, { date: i.invoiceDate, ref: i.number, memo: i.opening ? "Opening balance" : "Invoice", dr: total, cr: 0 });
    for (const p of invoicePayments(i)) add(who, { date: p.date, ref: i.number, memo: `Collection${p.reference ? ` · ${p.reference}` : ""}`, dr: 0, cr: paymentApplied(p) });
  }
  return toParties(ev, from, to, "debit");
}

/** Supplier subsidiary ledger: bills up (net of EWT, what's owed), payments down. */
export function apSubledger(expenses: Expense[], from: string, to: string): SubParty[] {
  const ev = new Map<string, { date: string; ref: string; memo: string; dr: number; cr: number }[]>();
  const add = (party: string, e: { date: string; ref: string; memo: string; dr: number; cr: number }) => ev.set(party, [...(ev.get(party) ?? []), e]);
  for (const e of expenses) {
    if (stateOf(e) !== "posted") continue;
    const who = e.supplierName || "—";
    if (e.kind === "return") {
      add(who, { date: e.date, ref: e.number, memo: `Purchase return${e.appliesToNumber ? ` on ${e.appliesToNumber}` : ""}`, dr: netPayable(e), cr: 0 });
      continue;
    }
    add(who, { date: e.date, ref: e.number, memo: e.opening ? "Opening balance" : "Bill", dr: 0, cr: netPayable(e) });
    for (const p of (e.payments ?? []).filter(isPosted)) add(who, { date: p.date, ref: e.number, memo: `Payment${p.reference ? ` · ${p.reference}` : ""}`, dr: Number(p.amount) || 0, cr: 0 });
  }
  return toParties(ev, from, to, "credit");
}

function toParties(ev: Map<string, { date: string; ref: string; memo: string; dr: number; cr: number }[]>, from: string, to: string, normal: "debit" | "credit"): SubParty[] {
  const sign = normal === "debit" ? 1 : -1;
  const out: SubParty[] = [];
  for (const [party, list] of ev) {
    const sorted = list.filter((x) => !to || x.date <= to).sort((a, b) => a.date.localeCompare(b.date) || a.ref.localeCompare(b.ref));
    let bal = 0;
    for (const x of sorted) if (from && x.date < from) bal += sign * (x.dr - x.cr);
    const opening = r2(bal);
    const lines: SubLine[] = [];
    for (const x of sorted) {
      if (from && x.date < from) continue;
      bal += sign * (x.dr - x.cr);
      lines.push({ date: x.date, ref: x.ref, memo: x.memo, debit: r2(x.dr), credit: r2(x.cr), balance: r2(bal) });
    }
    if (!lines.length && Math.abs(opening) < 0.005) continue;
    out.push({ party, opening, lines, closing: r2(bal) });
  }
  return out.sort((a, b) => a.party.localeCompare(b.party));
}
