// Copied from the web app (src/lib/tax-payments.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Tax payment vouchers (PRD §7, Technical Design §6): paying a BIR return.
 * Recorded from the return's page; each one posts
 *
 *   DR the tax payable the return settles     CR the cash or bank account paid from
 *
 * and lands in the Cash Disbursements Journal (posting type "tax-payment").
 *
 *   0619-E, 1601-EQ   Withholding Tax Payable - Expanded (what the bills credited)
 *   2550Q             Output VAT. The books carry no separate VAT Payable: output
 *                     and input VAT stay in their own accounts, so the payment
 *                     brings down the net VAT owed (Output VAT less Input VAT).
 *   2551Q             Percentage Tax Payable (created on first use)
 *
 * The 1601-EQ reads the 0619-E payments recorded for the quarter's first two
 * months as its Items 20 and 21; a month with none recorded falls back to the
 * tax withheld on that month's bills.
 *
 * Stored in the synced "tax" store (ids "taxpay-…"), which the owner and the
 * accountant write. Each is dated, so the period lock covers it.
 */

import * as books from "@/books/store";
import { Rec, queuePush, stampChanged } from "@/books/sync";

export type TaxForm = "0619-E" | "1601-EQ" | "2550Q" | "2551Q";
export const TAX_FORMS: TaxForm[] = ["0619-E", "1601-EQ", "2550Q", "2551Q"];

export type TaxPayment = {
  id: string;
  type: "tax-payment";
  form: TaxForm;
  year: number;
  /** Month (1–12) for a monthly form, quarter (1–4) for a quarterly one. */
  period: number;
  amount: number;
  /** yyyy-mm-dd paid. */
  date: string;
  accountId: string;
  accountName: string;
  /** Bank reference, eFPS/eBIRForms confirmation or OR number. */
  reference: string;
  memo?: string;
  createdAt: string;
  updatedAt?: number;
  /** Voided (T35): kept with its reference, counts for nothing. */
  state?: "void";
  voidedAt?: string;
  voidedBy?: string;
};

const KEY = "ath:tax";
export const MONTHLY: ReadonlySet<TaxForm> = new Set(["0619-E"]);
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

export const isTaxPayment = (r: { id?: string; type?: unknown }): boolean => r?.type === "tax-payment";
export const taxPaymentId = () => `taxpay-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;

/** "0619-E · July 2026", "2550Q · Q3 2026". */
export function periodLabel(p: Pick<TaxPayment, "form" | "year" | "period">): string {
  return MONTHLY.has(p.form) ? `${MONTHS[p.period - 1]} ${p.year}` : `Q${p.period} ${p.year}`;
}

function readTaxStore(): Rec[] {
  try {
    const v = JSON.parse(books.getItem(KEY) || "[]");
    return Array.isArray(v) ? (v as Rec[]) : [];
  } catch {
    return [];
  }
}

/** Every payment that stands — voided ones stay in the store but count for nothing. */
export function loadTaxPayments(): TaxPayment[] {
  if (typeof window === "undefined") return [];
  return (readTaxStore().filter((r) => isTaxPayment(r) && r.state !== "void") as unknown as TaxPayment[]).sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id));
}

/** Payments recorded against one return. */
export const paymentsFor = (form: TaxForm, year: number, period: number) =>
  loadTaxPayments().filter((p) => p.form === form && p.year === year && p.period === period);

/** Total paid on one return, or null when none is recorded. */
export function paidOn(form: TaxForm, year: number, period: number): number | null {
  const ps = paymentsFor(form, year, period);
  return ps.length ? Math.round(ps.reduce((s, p) => s + (Number(p.amount) || 0), 0) * 100) / 100 : null;
}

function write(list: Rec[]) {
  const stamped = stampChanged("tax", list);
  books.setItem(KEY, JSON.stringify(stamped));
  queuePush("tax", stamped);
}

export function saveTaxPayment(p: TaxPayment): TaxPayment {
  const list = readTaxStore();
  const rec = { ...p, type: "tax-payment" as const, amount: Math.round((Number(p.amount) || 0) * 100) / 100 };
  const i = list.findIndex((r) => r.id === p.id);
  if (i >= 0) list[i] = rec as unknown as Rec;
  else list.push(rec as unknown as Rec);
  write(list);
  return rec;
}

/** A recorded payment is voided, never deleted (PRD §7, T35): it leaves the books and the return's credits. */
export function voidTaxPayment(id: string, by?: string) {
  write(readTaxStore().map((r) => (r.id === id ? { ...r, state: "void", voidedAt: new Date().toISOString(), ...(by ? { voidedBy: by } : {}) } : r)));
}
