// Copied from the web app (src/lib/tax-tables.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Tax tables (PRD §7, T61): the rates, thresholds and due-date rules the app
 * computes with, each rate with the date it took effect. Defaults live here;
 * a system admin can override them without a deploy (Admin › Tax tables →
 * Firestore system/taxTables, admin-write only). Every device keeps the last
 * copy it read, so reads stay synchronous.
 *
 * Returns ask for the value in force on the period's date (valueOn): a rate
 * change takes effect for periods from its date, and older periods keep the
 * old one. Line-level VAT on invoices and bills uses the rate in force today.
 */

export type Dated = { from: string; value: number };
export type DueRules = {
  /** 2550Q / 2551Q: days after the quarter closes. */
  vatQuarterDays: number;
  /** 1702Q: days after quarters 1–3 close. */
  itQuarterDays: number;
  /** 0619-E and 1601-C: day of the following month. */
  ewtMonthlyDay: number;
  /** 1601-C for December: day of January. */
  compDecemberDay: number;
  /** Form 2307 to payees: day of the month after the quarter. */
  cert2307Day: number;
  /** Annual ITR (1702 / 1701): day of the fourth month after year-end. */
  annualItrDay: number;
  /** Loose-leaf / computerized books: days after year-end to bind. */
  booksDays: number;
};
export type TaxTables = { vatRate: Dated[]; percentageTax: Dated[]; vatThreshold: Dated[]; due: DueRules; updatedAt?: number; updatedBy?: string };

export const DEFAULT_TABLES: TaxTables = {
  // NIRC §106/108 as amended by RA 9337: 12% from February 2006.
  vatRate: [{ from: "2006-02-01", value: 0.12 }],
  // NIRC §116: 3%; 1% from 1 July 2020 to 30 June 2023 (CREATE, RA 11534); back to 3% after.
  percentageTax: [
    { from: "2018-01-01", value: 0.03 },
    { from: "2020-07-01", value: 0.01 },
    { from: "2023-07-01", value: 0.03 },
  ],
  // TRAIN (RA 10963): ₱3,000,000 from 2018.
  vatThreshold: [{ from: "2018-01-01", value: 3_000_000 }],
  due: { vatQuarterDays: 25, itQuarterDays: 60, ewtMonthlyDay: 10, compDecemberDay: 15, cert2307Day: 20, annualItrDay: 15, booksDays: 15 },
};

const KEY = "ath:tax-tables";
export const TAX_TABLES_CHANGED = "ath:tax-tables-changed";
const isIso = (s: unknown): s is string => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);

/** A dated list cleaned up: valid rows only, oldest first. Falls back to the default when nothing valid is left. */
function cleanList(list: unknown, fallback: Dated[], max: number): Dated[] {
  const rows = (Array.isArray(list) ? list : []).filter((r): r is Dated => !!r && isIso((r as Dated).from) && typeof (r as Dated).value === "number" && (r as Dated).value >= 0 && (r as Dated).value <= max);
  return rows.length ? [...rows].sort((a, b) => a.from.localeCompare(b.from)) : fallback;
}

/** Overrides on top of the defaults; anything malformed keeps the default. */
export function mergeTables(o: Partial<TaxTables> | null | undefined): TaxTables {
  const d = DEFAULT_TABLES;
  const due = { ...d.due };
  for (const k of Object.keys(due) as (keyof DueRules)[]) {
    const v = (o?.due as Partial<DueRules> | undefined)?.[k];
    if (typeof v === "number" && Number.isInteger(v) && v >= 1 && v <= 120) due[k] = v;
  }
  return {
    vatRate: cleanList(o?.vatRate, d.vatRate, 0.5),
    percentageTax: cleanList(o?.percentageTax, d.percentageTax, 0.5),
    vatThreshold: cleanList(o?.vatThreshold, d.vatThreshold, 1e12),
    due,
    ...(typeof o?.updatedAt === "number" ? { updatedAt: o.updatedAt } : {}),
    ...(typeof o?.updatedBy === "string" ? { updatedBy: o.updatedBy } : {}),
  };
}

// Read from localStorage once, then kept in memory: line amounts ask for the VAT rate on every row,
// so a hot path must not touch storage. keepTaxTables (and another tab's write) drop the copy.
let cache: TaxTables | null = null;
/** The tables in force on this device (defaults until an override has been read). */
export function taxTables(): TaxTables {
  if (cache) return cache;
  let o: Partial<TaxTables> | null = null;
  try {
    const raw = typeof window === "undefined" ? null : localStorage.getItem(KEY);
    o = raw ? JSON.parse(raw) : null;
  } catch {}
  cache = mergeTables(o);
  return cache;
}
if (typeof window !== "undefined" && typeof window.addEventListener === "function")
  window.addEventListener("storage", (e) => {
    if ((e as StorageEvent).key === KEY) cache = null;
  });

/** The value in force on a date (yyyy-mm-dd): the latest row from on or before it; the earliest row for older dates. */
export function valueOn(list: Dated[], date: string): number {
  let v = list[0]?.value ?? 0;
  for (const r of list) if (r.from <= date) v = r.value;
  return v;
}

// Manila date, worked out at most once a minute (toLocaleDateString with a time zone is slow).
let day: { at: number; v: string } = { at: 0, v: "" };
const today = () => {
  const now = Date.now();
  if (now - day.at > 60_000) day = { at: now, v: new Date(now).toLocaleDateString("en-CA", { timeZone: "Asia/Manila" }) };
  return day.v;
};
export const vatRateOn = (date: string) => valueOn(taxTables().vatRate, date);
let vatNow: { t: TaxTables | null; d: string; v: number } = { t: null, d: "", v: 0.12 };
/** The VAT rate for line amounts: the one in force today (memoised — it is asked for on every line). */
export function currentVatRate(): number {
  const t = taxTables();
  const d = today();
  if (vatNow.t !== t || vatNow.d !== d) vatNow = { t, d, v: vatRateOn(d) };
  return vatNow.v;
}
export const percentageTaxOn = (date: string) => valueOn(taxTables().percentageTax, date);
export const vatThresholdOn = (date: string = today()) => valueOn(taxTables().vatThreshold, date);
export const dueRules = (): DueRules => taxTables().due;

/** Keep what the server holds (null: no override, the defaults apply). */
export function keepTaxTables(o: Partial<TaxTables> | null) {
  if (typeof window === "undefined") return;
  try {
    if (o) localStorage.setItem(KEY, JSON.stringify(o));
    else localStorage.removeItem(KEY);
  } catch {}
  cache = null;
  try {
    window.dispatchEvent(new Event(TAX_TABLES_CHANGED));
  } catch {}
}
