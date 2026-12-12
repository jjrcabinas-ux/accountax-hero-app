// Copied from the web app (src/lib/ledger.ts) by scripts/sync-books.mjs — edit it there, not here.
import { loadAccounts, normalBalanceFor } from "@/books/coa";
import { JournalEntry, loadPostedEntries } from "@/books/journal";
import { Invoice, invoicePayments, invoiceTotals, lineAmounts as invoiceLineAmounts, loadLiveInvoices, loadPostedCredits } from "@/books/invoices";
import { isPosted } from "@/books/record-state";
import { Expense, ewtAmount, expenseTotals, lineAmounts as expenseLineAmounts, loadPostedExpenses, loadPostedReturns, vatClaimable } from "@/books/expenses";
import { isVatRegistered } from "@/books/eis";
import { depSchedule, loadAssets } from "@/books/assets";
import { loadPrepaids, prepaidSchedule } from "@/books/prepaids";
import { SALES_CONTRA, TENDER_LABEL, loadPosSales } from "@/books/pos";
import { TaxPayment, loadTaxPayments, periodLabel } from "@/books/tax-payments";
import { activeCarryForward } from "@/books/carry-forward";

export { peso } from "@/books/money";
const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;

/** A single debit or credit to an account, from any source. */
export type Posting = {
  date: string;
  accountId: string;
  accountCode: string;
  accountName: string;
  debit: number;
  credit: number;
  sourceType: "journal" | "invoice" | "receipt" | "payment" | "credit" | "bill" | "bill-payment" | "tax-payment" | "depreciation" | "amortization" | "pos" | "opening";
  source: string; // JE-0001 / INV-0001 / BILL-0001 / FA-0001 / POS-0001
  memo: string;
};

/** Standard accounts the auto-posting relies on, by code. */
const STD = {
  ar: { code: "1200", name: "Accounts Receivable" },
  sales: { code: "4000", name: "Sales / Service Revenue" },
  outputVat: { code: "2100", name: "Output VAT" },
  cwt: { code: "1300", name: "Creditable Withholding Tax" },
  cash: { code: "1010", name: "Cash in Bank" },
  ap: { code: "2000", name: "Accounts Payable" },
  inputVat: { code: "1500", name: "Input VAT" },
  whtPayable: { code: "2200", name: "Withholding Tax Payable" },
  depExpense: { code: "5500", name: "Depreciation Expense" },
  accumDep: { code: "1710", name: "Accumulated Depreciation" },
  ptPayable: { code: "2150", name: "Percentage Tax Payable" },
  vatWithheld: { code: "1510", name: "Creditable VAT Withheld" },
  prepaid: { code: "1600", name: "Prepaid Expenses" },
} as const;

/**
 * Secondary way to find a standard account if its code was ever changed (the
 * user can freely edit codes in the Chart of Accounts) — match by name so the
 * posting still lands on the real account instead of a synthetic fallback.
 */
const NAME_HINTS: Partial<Record<keyof typeof STD, RegExp>> = {
  ar: /accounts receivable/i,
  sales: /sales|service revenue/i,
  outputVat: /output vat/i,
  cwt: /creditable withholding/i,
  cash: /cash in bank/i,
  ap: /accounts payable/i,
  inputVat: /input vat/i,
  whtPayable: /withholding.*expanded|expanded.*withholding/i,
  depExpense: /depreciation expense/i,
  accumDep: /accumulated depreciation/i,
  ptPayable: /percentage tax payable/i,
  vatWithheld: /creditable vat withheld/i,
  prepaid: /prepaid/i,
};

type Ref = { accountId: string; accountCode: string; accountName: string };

function resolver() {
  const accounts = loadAccounts();
  const byId = new Map(accounts.map((a) => [a.id, a]));
  const byCode = new Map(accounts.map((a) => [a.code, a]));
  const byName = new Map(accounts.map((a) => [a.name.trim().toLowerCase(), a]));
  const std = (k: keyof typeof STD): Ref => {
    const s = STD[k];
    const hint = NAME_HINTS[k];
    // A seeded account keeps its id for life ("acct-<seed code>"), so the id is
    // the handle that survives the chart being renumbered; the name is next;
    // the literal code is the last resort, since codes now move.
    const a = byId.get(`acct-${s.code}`) ?? (hint ? accounts.find((x) => !x.archived && hint.test(x.name)) : undefined) ?? byCode.get(s.code);
    return { accountId: a?.id ?? s.code, accountCode: a?.code ?? s.code, accountName: a?.name ?? s.name };
  };
  // A stored line carries the code and name as they were when it was written.
  // Report the account's CURRENT code and name, so a renumbered or renamed
  // account shows the same way in the journals and ledgers as in the chart.
  const live = (id: string, code: string, name: string): Ref => {
    const a = byId.get(id);
    return a ? { accountId: a.id, accountCode: a.code, accountName: a.name } : { accountId: id, accountCode: code, accountName: name };
  };
  // Map a payment's deposit account (by name) to a COA account, else fall back to Cash in Bank.
  const cashByName = (name: string): Ref => {
    const a = name ? byName.get(name.trim().toLowerCase()) : undefined;
    return a ? { accountId: a.id, accountCode: a.code, accountName: a.name } : std("cash");
  };
  // An account found by its exact name (the POS contra-revenue accounts,
  // created on first use), else the standard fallback.
  const named = (name: string, fallback: keyof typeof STD): Ref => {
    const a = byName.get(name.trim().toLowerCase());
    return a ? { accountId: a.id, accountCode: a.code, accountName: a.name } : std(fallback);
  };
  // An account chosen by id (e.g. per-asset overrides), else the standard fallback.
  const byIdOr = (id: string | undefined, fallback: keyof typeof STD): Ref => {
    const a = id ? byId.get(id) : undefined;
    return a ? { accountId: a.id, accountCode: a.code, accountName: a.name } : std(fallback);
  };
  return { std, cashByName, byIdOr, named, live };
}

/**
 * Every posting in the books: manual journal entries, plus auto-posted sales
 * (accrual) and collections. Invoices and payments are never written into the
 * journal — their ledger impact is derived here so the source data stays clean.
 */
type Resolver = ReturnType<typeof resolver>;

/** A manual journal entry's lines as postings. */
function entryPostings(e: JournalEntry, { live }: Resolver): Posting[] {
  return e.lines.map((l) => ({
    date: e.date,
    ...live(l.accountId, l.accountCode, l.accountName),
    debit: Number(l.debit) || 0,
    credit: Number(l.credit) || 0,
    sourceType: "journal" as const,
    source: e.number,
    memo: e.memo || l.description || "",
  }));
}

/**
 * A credit memo (PRD AR-06): the sale undone by the amount credited. DR Sales
 * Returns and Allowances (net of VAT), DR Output VAT, CR Accounts Receivable.
 * The contra-revenue account is created when the first memo is saved; until
 * it exists the debit falls on Sales itself.
 */
function creditPostings(cm: Invoice, { std, named }: Resolver): Posting[] {
  let net = 0;
  let vat = 0;
  for (const l of cm.lines) {
    const a = invoiceLineAmounts(l, cm.amountsAre);
    net += a.net;
    vat += a.vat;
  }
  net = r2(net);
  vat = r2(vat);
  const total = r2(net + vat);
  if (total <= 0) return [];
  const who = cm.customerName || "Walk-in";
  const ref = cm.appliesToNumber ? ` (${cm.appliesToNumber})` : "";
  const out: Posting[] = [{ date: cm.invoiceDate, ...named(SALES_CONTRA.returns, "sales"), debit: net, credit: 0, sourceType: "credit", source: cm.number, memo: `Credit memo — ${who}${ref}` }];
  if (vat > 0) out.push({ date: cm.invoiceDate, ...std("outputVat"), debit: vat, credit: 0, sourceType: "credit", source: cm.number, memo: `Output VAT reversed — ${who}${ref}` });
  out.push({ date: cm.invoiceDate, ...std("ar"), debit: 0, credit: total, sourceType: "credit", source: cm.number, memo: `Credit memo — ${who}${ref}` });
  return out;
}

/** The payable a return's payment settles (lib/tax-payments.ts). */
const TAX_PAYABLE: Record<TaxPayment["form"], keyof typeof STD> = { "0619-E": "whtPayable", "1601-EQ": "whtPayable", "2550Q": "outputVat", "2551Q": "ptPayable" };

/** A BIR tax payment: DR the payable it settles, CR the account it was paid from (Cash Disbursements Journal). */
function taxPaymentPostings(p: TaxPayment, { std, cashByName }: Resolver): Posting[] {
  const amt = r2(Number(p.amount) || 0);
  if (amt <= 0) return [];
  const what = `BIR ${p.form} — ${periodLabel(p)}`;
  return [
    { date: p.date, ...std(TAX_PAYABLE[p.form]), debit: amt, credit: 0, sourceType: "tax-payment", source: p.reference ? `${p.form} ${p.reference}` : p.form, memo: what },
    { date: p.date, ...cashByName(p.accountName), debit: 0, credit: amt, sourceType: "tax-payment", source: p.reference ? `${p.form} ${p.reference}` : p.form, memo: what },
  ];
}

/** An invoice (or sales receipt) and its collections as postings. */
function invoicePostings(inv: Invoice, { std, cashByName }: Resolver): Posting[] {
  const out: Posting[] = [];
  const t = invoiceTotals(inv);
  // A sales receipt is a cash sale: DR the deposit account, CR Sales, CR Output VAT — no receivable in between.
  if (inv.kind === "receipt") {
    if (t.total <= 0) return out;
    const p = (inv.payments ?? [])[0];
    const who = inv.customerName || "Walk-in";
    out.push({ date: inv.invoiceDate, ...cashByName(p?.accountName ?? ""), debit: r2(t.total), credit: 0, sourceType: "receipt", source: inv.number, memo: `Sales receipt — ${who}` });
    out.push({ date: inv.invoiceDate, ...std("sales"), debit: 0, credit: r2(t.subtotal), sourceType: "receipt", source: inv.number, memo: `Sales — ${who}` });
    if (t.vat > 0) out.push({ date: inv.invoiceDate, ...std("outputVat"), debit: 0, credit: r2(t.vat), sourceType: "receipt", source: inv.number, memo: `Output VAT — ${who}` });
    return out;
  }
  // Sale recognised when invoiced (accrual): DR AR, CR Sales, CR Output VAT.
  // An open item brought in with the opening balances (T42) is already in the opening entry's AR: only its collections post.
  if (t.total > 0 && !inv.opening) {
    out.push({ date: inv.invoiceDate, ...std("ar"), debit: r2(t.total), credit: 0, sourceType: "invoice", source: inv.number, memo: `Invoice — ${inv.customerName}` });
    out.push({ date: inv.invoiceDate, ...std("sales"), debit: 0, credit: r2(t.subtotal), sourceType: "invoice", source: inv.number, memo: `Sales — ${inv.customerName}` });
    if (t.vat > 0)
      out.push({ date: inv.invoiceDate, ...std("outputVat"), debit: 0, credit: r2(t.vat), sourceType: "invoice", source: inv.number, memo: `Output VAT — ${inv.customerName}` });
  }
  // Collection: DR Cash, DR CWT (tax credit), CR AR for the applied amount.
  for (const p of invoicePayments(inv)) {
    const cash = Number(p.amount) || 0;
    const cwt = Number(p.taxWithheld) || 0;
    const vwh = Number(p.vatWithheld) || 0;
    const applied = r2(cash + cwt + vwh);
    if (applied <= 0) continue;
    if (cash > 0) out.push({ date: p.date, ...cashByName(p.accountName), debit: cash, credit: 0, sourceType: "payment", source: inv.number, memo: `Collection — ${inv.customerName}` });
    if (cwt > 0) out.push({ date: p.date, ...std("cwt"), debit: cwt, credit: 0, sourceType: "payment", source: inv.number, memo: `CWT (BIR 2307) — ${inv.customerName}` });
    if (vwh > 0) out.push({ date: p.date, ...std("vatWithheld"), debit: vwh, credit: 0, sourceType: "payment", source: inv.number, memo: `VAT withheld by government — ${inv.customerName}` });
    out.push({ date: p.date, ...std("ar"), debit: 0, credit: applied, sourceType: "payment", source: inv.number, memo: `Collection — ${inv.customerName}` });
  }
  return out;
}

/** A bill and its payments as postings. */
function expensePostings(exp: Expense, { std, cashByName, live }: Resolver): Posting[] {
  const out: Posting[] = [];
  const t = expenseTotals(exp);
  // Bill recognised when recorded (accrual): DR expense accounts, DR Input VAT, CR Accounts Payable.
  // An open bill brought in with the opening balances (T42) is already in the opening entry's AP: only its payments post.
  if (t.total > 0 && !exp.opening) {
    const reg = isVatRegistered();
    for (const l of exp.lines) {
      const a = expenseLineAmounts(l, exp.amountsAre);
      // VAT the business can't claim (it isn't VAT-registered) is part of the cost.
      const net = vatClaimable(l, reg) ? a.net : r2(a.net + a.vat);
      if (net > 0)
        out.push({
          date: exp.date,
          ...live(l.accountId, l.accountCode, l.accountName),
          debit: r2(net),
          credit: 0,
          sourceType: "bill",
          source: exp.number,
          memo: `Expense — ${exp.supplierName}`,
        });
    }
    if (t.inputVat > 0) out.push({ date: exp.date, ...std("inputVat"), debit: r2(t.inputVat), credit: 0, sourceType: "bill", source: exp.number, memo: `Input VAT — ${exp.supplierName}` });
    // EWT accrued now (a liability); the supplier payable is the gross less EWT.
    const ewt = ewtAmount(exp);
    if (ewt > 0) out.push({ date: exp.date, ...std("whtPayable"), debit: 0, credit: r2(ewt), sourceType: "bill", source: exp.number, memo: `EWT (BIR 2307) — ${exp.supplierName}` });
    out.push({ date: exp.date, ...std("ap"), debit: 0, credit: r2(t.total - ewt), sourceType: "bill", source: exp.number, memo: `Bill — ${exp.supplierName}` });
  }
  // Bill payment: DR Accounts Payable, CR Cash/bank (cash only — EWT already accrued).
  for (const p of (exp.payments ?? []).filter(isPosted)) {
    const cash = Number(p.amount) || 0;
    if (cash <= 0) continue;
    out.push({ date: p.date, ...std("ap"), debit: cash, credit: 0, sourceType: "bill-payment", source: exp.number, memo: `Payment — ${exp.supplierName}` });
    out.push({ date: p.date, ...cashByName(p.accountName), debit: 0, credit: cash, sourceType: "bill-payment", source: exp.number, memo: `Payment — ${exp.supplierName}` });
  }
  return out;
}

/**
 * A purchase return / supplier credit memo (T50): the bill's posting turned
 * around — DR Accounts Payable (total less EWT), DR EWT payable, CR Input VAT,
 * CR the expense accounts — on the return's date.
 */
function returnPostings(ret: Expense, { std, live }: Resolver): Posting[] {
  const t = expenseTotals(ret);
  if (t.total <= 0) return [];
  const out: Posting[] = [];
  const reg = isVatRegistered();
  const who = ret.supplierName;
  const ref = ret.appliesToNumber ? ` (${ret.appliesToNumber})` : "";
  const ewt = ewtAmount(ret);
  out.push({ date: ret.date, ...std("ap"), debit: r2(t.total - ewt), credit: 0, sourceType: "bill", source: ret.number, memo: `Purchase return — ${who}${ref}` });
  if (ewt > 0) out.push({ date: ret.date, ...std("whtPayable"), debit: r2(ewt), credit: 0, sourceType: "bill", source: ret.number, memo: `EWT reversed — ${who}${ref}` });
  if (t.inputVat > 0) out.push({ date: ret.date, ...std("inputVat"), debit: 0, credit: r2(t.inputVat), sourceType: "bill", source: ret.number, memo: `Input VAT reversed — ${who}${ref}` });
  for (const l of ret.lines) {
    const a = expenseLineAmounts(l, ret.amountsAre);
    const net = vatClaimable(l, reg) ? a.net : r2(a.net + a.vat);
    if (net > 0) out.push({ date: ret.date, ...live(l.accountId, l.accountCode, l.accountName), debit: 0, credit: r2(net), sourceType: "bill", source: ret.number, memo: `Purchase return — ${who}${ref}` });
  }
  return out;
}

/**
 * What a document would post, whatever its state — the Review queue's preview.
 * The same functions build the books, so the preview is exactly what posting adds.
 */
export function previewPostings(
  doc:
    | { kind: "invoice"; rec: Invoice }
    | { kind: "credit"; rec: Invoice }
    | { kind: "bill"; rec: Expense }
    | { kind: "return"; rec: Expense }
    | { kind: "journal"; rec: JournalEntry }
    | { kind: "collection"; rec: Invoice; paymentId: string }
    | { kind: "bill-payment"; rec: Expense; paymentId: string },
): Posting[] {
  const r = resolver();
  if (doc.kind === "invoice") return invoicePostings(doc.rec, r);
  if (doc.kind === "credit") return creditPostings(doc.rec, r);
  if (doc.kind === "bill") return expensePostings(doc.rec, r);
  if (doc.kind === "return") return returnPostings(doc.rec, r);
  if (doc.kind === "journal") return entryPostings(doc.rec, r);
  // One payment on its own: the document with no lines (so nothing of its own posts) and only that payment, as if posted.
  const one = <P extends { id: string }>(ps: P[] | undefined) => (ps ?? []).filter((p) => p.id === doc.paymentId).map((p) => ({ ...p, state: "posted" as const }));
  if (doc.kind === "collection") return invoicePostings({ ...doc.rec, kind: "invoice", lines: [], payments: one(doc.rec.payments) }, r);
  return expensePostings({ ...doc.rec, lines: [], payments: one(doc.rec.payments) }, r);
}

/**
 * Every posting in the books: manual journal entries, plus auto-posted sales
 * (accrual) and collections. Invoices and payments are never written into the
 * journal — their ledger impact is derived here so the source data stays clean.
 * Only posted documents count (lib/record-state.ts).
 */
export function allPostings(): Posting[] {
  const all = rawPostings();
  // A saved year end (lib/carry-forward.ts): its balances stand in for everything up to it.
  const cf = activeCarryForward();
  if (!cf) return all;
  const out: Posting[] = [];
  for (const [accountId, b] of Object.entries(cf.balances)) {
    if (Math.abs(b.net) < 0.005) continue;
    out.push({ date: cf.through, accountId, accountCode: b.code, accountName: b.name, debit: b.net > 0 ? b.net : 0, credit: b.net < 0 ? -b.net : 0, sourceType: "opening", source: "BF", memo: "Balance brought forward" });
  }
  for (const p of all) if (p.date > cf.through) out.push(p);
  return out;
}

/** Every posting from every record on this device, from the first. */
function rawPostings(): Posting[] {
  const r = resolver();
  const { std, byIdOr, named } = r;
  const out: Posting[] = [];
  for (const e of loadPostedEntries()) out.push(...entryPostings(e, r));
  for (const inv of loadLiveInvoices()) out.push(...invoicePostings(inv, r));
  for (const cm of loadPostedCredits()) out.push(...creditPostings(cm, r));
  for (const exp of loadPostedExpenses()) out.push(...expensePostings(exp, r));
  for (const ret of loadPostedReturns()) out.push(...returnPostings(ret, r));
  for (const tp of loadTaxPayments()) out.push(...taxPaymentPostings(tp, r));

  // POS Z-readings — cash sales. Tenders in; senior citizen and PWD discounts
  // and returns as contra-revenue; sales net of VAT and output VAT out. The
  // dialog refuses a reading that does not balance, so this always does.
  for (const z of loadPosSales()) {
    const who = `POS ${z.machine}`;
    for (const t of z.tenders) {
      const amt = Number(t.amount) || 0;
      if (amt <= 0) continue;
      out.push({ date: z.date, ...byIdOr(t.accountId, "cash"), debit: r2(amt), credit: 0, sourceType: "pos", source: z.number, memo: `${who} — ${TENDER_LABEL[t.method]}` });
    }
    if (z.scDiscount > 0) out.push({ date: z.date, ...named(SALES_CONTRA.sc, "sales"), debit: r2(z.scDiscount), credit: 0, sourceType: "pos", source: z.number, memo: `${who} — senior citizen discount` });
    if (z.pwdDiscount > 0) out.push({ date: z.date, ...named(SALES_CONTRA.pwd, "sales"), debit: r2(z.pwdDiscount), credit: 0, sourceType: "pos", source: z.number, memo: `${who} — PWD discount` });
    if (z.returns > 0) out.push({ date: z.date, ...named(SALES_CONTRA.returns, "sales"), debit: r2(z.returns), credit: 0, sourceType: "pos", source: z.number, memo: `${who} — returns and voids` });
    const net = r2((Number(z.vatable) || 0) + (Number(z.exempt) || 0) + (Number(z.zeroRated) || 0));
    if (net > 0) out.push({ date: z.date, ...std("sales"), debit: 0, credit: net, sourceType: "pos", source: z.number, memo: `${who} — Z-reading sales` });
    if (z.vat > 0) out.push({ date: z.date, ...std("outputVat"), debit: 0, credit: r2(z.vat), sourceType: "pos", source: z.number, memo: `${who} — output VAT` });
  }

  // Monthly straight-line depreciation, derived from the fixed-asset register
  // (full life — reports bound it by their own To date).
  for (const fa of loadAssets()) {
    const depExp = byIdOr(fa.depExpenseId, "depExpense");
    const accum = byIdOr(fa.accumDepId, "accumDep");
    for (const m of depSchedule(fa)) {
      out.push({ date: m.date, ...depExp, debit: m.amount, credit: 0, sourceType: "depreciation", source: fa.number, memo: `Depreciation — ${fa.name}` });
      out.push({ date: m.date, ...accum, debit: 0, credit: m.amount, sourceType: "depreciation", source: fa.number, memo: `Depreciation — ${fa.name}` });
    }
  }

  // Prepayments expensed month by month (lib/prepaids.ts): Dr the expense, Cr the prepayment.
  for (const pp of loadPrepaids()) {
    const exp = byIdOr(pp.expenseAccountId, "depExpense");
    const pre = byIdOr(pp.prepaidAccountId, "prepaid");
    for (const m of prepaidSchedule(pp)) {
      out.push({ date: m.date, ...exp, debit: m.amount, credit: 0, sourceType: "amortization", source: pp.number, memo: `Prepayment expensed — ${pp.name}` });
      out.push({ date: m.date, ...pre, debit: 0, credit: m.amount, sourceType: "amortization", source: pp.number, memo: `Prepayment expensed — ${pp.name}` });
    }
  }

  return out;
}

const byDate = (a: Posting, b: Posting) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source);

export type LedgerRow = Posting & { balance: number };

/** One account's ledger over a period, with opening and closing balances (in normal-balance orientation). */
export function ledgerForAccount(accountId: string, from: string, to: string) {
  const account = loadAccounts().find((a) => a.id === accountId);
  const sign = account && normalBalanceFor(account.type) === "credit" ? -1 : 1;
  const posts = allPostings().filter((p) => p.accountId === accountId);

  let opening = 0;
  for (const p of posts) if (from && p.date < from) opening += sign * (p.debit - p.credit);

  const rows: LedgerRow[] = [];
  let bal = opening;
  for (const p of posts.filter((p) => (!from || p.date >= from) && (!to || p.date <= to)).sort(byDate)) {
    bal += sign * (p.debit - p.credit);
    rows.push({ ...p, balance: r2(bal) });
  }
  return { opening: r2(opening), rows, closing: r2(bal), normalBalance: account ? normalBalanceFor(account.type) : "debit" };
}

/** One entry of the General Journal: its lines, debits first, credits after. */
export type JournalEntryView = {
  key: string;
  date: string;
  source: string;
  sourceType: Posting["sourceType"];
  lines: Posting[];
  debit: number;
  credit: number;
};

/*
 * The General Journal is the book of original entry for whatever the special
 * journals do not carry. This app keeps the four standard ones, and each
 * posting type has exactly one home:
 *
 *   invoice       -> Sales Journal
 *   credit        -> General Journal (a credit memo is no sale; it adjusts one)
 *   payment       -> Cash Receipts Journal
 *   pos           -> Sales Journal (the sale) and Cash Receipts Journal (the tenders)
 *   bill          -> Purchase Journal
 *   bill-payment  -> Cash Disbursements Journal
 *   tax-payment   -> Cash Disbursements Journal (a BIR return paid)
 *
 * What is left — manual entries, credit memos and monthly depreciation — is the General
 * Journal. Adding any of the four above here would list the same transaction
 * in two books.
 */
const GENERAL_JOURNAL_SOURCES: ReadonlySet<Posting["sourceType"]> = new Set(["journal", "depreciation", "amortization", "credit"]);

/**
 * Postings regrouped into the entries they came from, in date order. Postings
 * are flat, so an entry is rebuilt from (date, type, source): a JE number is
 * unique on its own, and depreciation posts one DR/CR pair per asset per
 * month, which is also what one entry should be.
 */
export function generalJournal(from: string, to: string): JournalEntryView[] {
  const groups = new Map<string, JournalEntryView>();
  for (const p of allPostings()) {
    if (!GENERAL_JOURNAL_SOURCES.has(p.sourceType)) continue;
    if ((from && p.date < from) || (to && p.date > to)) continue;
    const key = `${p.date}|${p.sourceType}|${p.source}`;
    const g = groups.get(key) ?? { key, date: p.date, source: p.source, sourceType: p.sourceType, lines: [], debit: 0, credit: 0 };
    g.lines.push(p);
    g.debit += p.debit;
    g.credit += p.credit;
    groups.set(key, g);
  }
  const entries = [...groups.values()];
  for (const g of entries) {
    // Journal form: debits above credits. Stable, so emission order survives within each side.
    g.lines = [...g.lines.filter((l) => l.debit > 0), ...g.lines.filter((l) => !(l.debit > 0))];
    g.debit = r2(g.debit);
    g.credit = r2(g.credit);
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date) || a.source.localeCompare(b.source, undefined, { numeric: true }));
}

export type TrialBalanceRow = { accountId: string; code: string; name: string; debit: number; credit: number };

/** Net balance of every account with activity as of a date, in debit/credit columns. */
export function trialBalance(asOf: string) {
  const agg = new Map<string, { code: string; name: string; net: number }>();
  for (const p of allPostings()) {
    if (asOf && p.date > asOf) continue;
    const cur = agg.get(p.accountId) ?? { code: p.accountCode, name: p.accountName, net: 0 };
    cur.net += p.debit - p.credit;
    agg.set(p.accountId, cur);
  }
  const rows: TrialBalanceRow[] = [];
  let totalDebit = 0;
  let totalCredit = 0;
  for (const [accountId, v] of agg) {
    const net = r2(v.net);
    if (Math.abs(net) < 0.005) continue;
    const debit = net > 0 ? net : 0;
    const credit = net < 0 ? -net : 0;
    totalDebit += debit;
    totalCredit += credit;
    rows.push({ accountId, code: v.code, name: v.name, debit, credit });
  }
  rows.sort((a, b) => a.code.localeCompare(b.code, undefined, { numeric: true }));
  return { rows, totalDebit: r2(totalDebit), totalCredit: r2(totalCredit), balanced: Math.abs(totalDebit - totalCredit) < 0.005 };
}
