// Copied from the web app (src/lib/compliance.ts) by scripts/sync-books.mjs — edit it there, not here.
import { fiscalQuarterOf, fiscalQuarterRange, fiscalYearRange, isFiscalYear, quarterLabel } from "@/books/fiscal";
import { incomeTaxRegime, isIndividual, isVatRegistered, loadProfile, withholds } from "@/books/eis";
import { loadTax } from "@/books/bir";
import { nextWorkingDay } from "@/books/holidays";
import { dueRules } from "@/books/tax-tables";

/*
 * BIR filing calendar, derived from statutory rules. Whether each return was
 * filed or paid lives in filing-status.ts (T48). A due date that lands on a
 * weekend or holiday moves to the next working day (holidays.ts). Dates
 * follow the EOPT-era schedule:
 *   - 0619-E monthly EWT remittance: 10th of the following month, for the
 *     first two months of each calendar quarter only
 *   - 1601-EQ quarterly EWT: last day of the month after the calendar quarter
 *   - 2550Q quarterly VAT (or 2551Q percentage tax, for a non-VAT business): 25 days after the close of the taxable quarter
 *   - 1702Q quarterly income tax: 60 days after the close of quarters 1–3
 *   - 1702 annual income tax: 15th day of the fourth month after year-end
 *
 * Withholding runs on calendar months and quarters whatever the books use;
 * VAT and income tax follow the accounting period (Settings › Accounting).
 */

export type Deadline = {
  key: string;
  label: string;
  cadence: string;
  date: string; // yyyy-mm-dd
  daysLeft: number;
};

const iso = (y: number, m: number, d: number) => `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;

const daysBetween = (fromIso: string, toIso: string) =>
  Math.round((new Date(toIso + "T00:00:00").getTime() - new Date(fromIso + "T00:00:00").getTime()) / 86_400_000);

/** Add whole months to a (year, month) pair; month is 1-based. */
const addMonths = (y: number, m: number, n: number): [number, number] => {
  const t = y * 12 + (m - 1) + n;
  return [Math.floor(t / 12), (t % 12) + 1];
};

const lastDayOf = (y: number, m: number) => new Date(y, m, 0).getDate();

/** A date plus n days (local time). */
const plusDays = (date: string, n: number) => {
  const [y, m, d] = date.split("-").map(Number);
  const dt = new Date(y, m - 1, d + n);
  return iso(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
};

/** Fiscal quarters starting one before today's, in order — the previous quarter's deadline can still be ahead. */
function quartersFrom(todayIso: string, count: number): { fy: number; q: number }[] {
  const cur = fiscalQuarterOf(todayIso);
  let { fy, q } = cur.q === 1 ? { fy: cur.fy - 1, q: 4 } : { fy: cur.fy, q: cur.q - 1 };
  const out: { fy: number; q: number }[] = [];
  for (let i = 0; i < count; i++) {
    out.push({ fy, q });
    if (q === 4) { fy++; q = 1; } else q++;
  }
  return out;
}

/** The next few statutory deadlines on or after `todayIso`, soonest first. */
export function nextDeadlines(todayIso: string): Deadline[] {
  const [y, m] = todayIso.split("-").map(Number);
  const out: Deadline[] = [];
  const D = dueRules();
  const push = (key: string, label: string, cadence: string, date: string) =>
    out.push({ key, label, cadence, date: nextWorkingDay(date), daysLeft: daysBetween(todayIso, nextWorkingDay(date)) });

  // Withholding (calendar). Months 1 and 2 of a quarter: 0619-E by the 10th
  // of the next month. Month 3: no 0619-E — the 1601-EQ covers the quarter,
  // due on the last day of the following month.
  let monthly = "";
  let quarterly = "";
  for (let i = -1; i < 4 && (!monthly || !quarterly); i++) {
    const [wy, wm] = addMonths(y, m, i); // the month tax was withheld in
    const [ny, nm] = addMonths(wy, wm, 1);
    if (wm % 3 !== 0) {
      const due = iso(ny, nm, D.ewtMonthlyDay);
      if (!monthly && due >= todayIso) monthly = due;
    } else {
      const due = iso(ny, nm, lastDayOf(ny, nm));
      if (!quarterly && due >= todayIso) quarterly = due;
    }
  }
  // Only a business that withholds files these (T43).
  if (monthly && withholds()) push("ewt", "Withholding Tax (0619-E)", "Monthly", monthly);
  if (quarterly && withholds()) push("ewt-q", "Withholding Tax (1601-EQ)", "Quarterly", quarterly);

  // 2550Q: 25 days after the taxable quarter closes.
  for (const { fy, q } of quartersFrom(todayIso, 6)) {
    const due = plusDays(fiscalQuarterRange(fy, q).to, D.vatQuarterDays);
    if (due >= todayIso) {
      // An 8% sole proprietor pays no percentage tax: the 8% is in lieu of it (T43).
      if (isVatRegistered() || incomeTaxRegime() !== "eight") push("vat", isVatRegistered() ? "VAT Return (2550Q)" : "Percentage Tax (2551Q)", "Quarterly", due);
      break;
    }
  }

  // Income tax: quarters 1–3 file a 1702Q 60 days after the quarter; the
  // fourth quarter is the annual 1702, due the 15th of the fourth month after
  // year-end.
  // A sole proprietor files the 1701Q (May 15, Aug 15, Nov 15) and the annual 1701 (April 15), on the calendar year (T43).
  if (isIndividual()) {
    const y = Number(todayIso.slice(0, 4));
    const next = [
      [y, 4, 15, `Annual Income Tax (1701) · ${y - 1}`, "Annual"],
      [y, 5, 15, "Income Tax Return (1701Q)", "Quarterly"],
      [y, 8, 15, "Income Tax Return (1701Q)", "Quarterly"],
      [y, 11, 15, "Income Tax Return (1701Q)", "Quarterly"],
      [y + 1, 4, 15, `Annual Income Tax (1701) · ${y}`, "Annual"],
    ].map(([yy, mm, dd, l, c]) => ({ date: iso(yy as number, mm as number, dd as number), label: l as string, cadence: c as string })).find((d) => d.date >= todayIso);
    if (next) push("itr", next.label, next.cadence, next.date);
    return out.sort((a, b) => a.date.localeCompare(b.date));
  }
  for (const { fy, q } of quartersFrom(todayIso, 6)) {
    if (q < 4) {
      const due = plusDays(fiscalQuarterRange(fy, q).to, D.itQuarterDays);
      if (due >= todayIso) {
        push("itr", "Income Tax Return (1702Q)", "Quarterly", due);
        break;
      }
    } else {
      const [ey, em] = fiscalYearRange(fy).to.split("-").map(Number);
      const [dy, dm] = addMonths(ey, em, 4);
      const due = iso(dy, dm, D.annualItrDay);
      if (due >= todayIso) {
        push("itr", `Annual Income Tax (1702)${isFiscalYear() ? ` · FY${fy}` : ""}`, "Annual", due);
        break;
      }
    }
  }

  return out.sort((a, b) => a.date.localeCompare(b.date));
}

/* ---- Calendar ---- */

/** The three kinds the tax calendar colours and filters by. */
export type TaxEventKind = "vat" | "itr" | "wht";
/** One statutory deadline on the calendar: which return, for which period, and where to prepare it. */
export type TaxEvent = {
  id: string;
  kind: TaxEventKind;
  form: string;
  title: string;
  period: string;
  /** Due date, already moved to the next working day when the statutory date is a weekend or holiday. */
  date: string;
  href: string;
  /** For status lookups: the return's year and period number (month or quarter). */
  year?: number;
  periodNo?: number;
  /** The statutory date, when it differs from `date` (moved off a weekend or holiday). */
  statutory?: string;
};

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * Every deadline falling between `from` and `to` (inclusive), by the same
 * rules as nextDeadlines above — so the calendar can page back and forward.
 */
export function deadlinesBetween(from: string, to: string): TaxEvent[] {
  const out: TaxEvent[] = [];
  const inRange = (d: string) => d >= from && d <= to;
  const D = dueRules(); // day counts from the tax tables (T61)
  const add = (e: Omit<TaxEvent, "date" | "statutory"> & { due: string }) => {
    const { due, ...rest } = e;
    const date = nextWorkingDay(due);
    if (inRange(date)) out.push({ ...rest, date, ...(date !== due ? { statutory: due } : {}) });
  };
  const [fy0, fm0] = from.split("-").map(Number);
  const [ty, tm] = to.split("-").map(Number);
  const wht = withholds();
  const individual = isIndividual();
  const hasComp = typeof window !== "undefined" && loadTax().some((r) => r.id.startsWith("1601c-"));

  // Withholding, on calendar months: tax withheld in month wm is due the next month.
  for (let [wy, wm] = addMonths(fy0, fm0, -2); wht && wy * 12 + wm <= ty * 12 + tm; [wy, wm] = addMonths(wy, wm, 1)) {
    const [ny, nm] = addMonths(wy, wm, 1);
    if (wm % 3 !== 0) add({ id: `0619e-${wy}-${wm}`, kind: "wht", form: "0619-E", title: "Monthly EWT remittance", period: `${MON[wm - 1]} ${wy}`, due: iso(ny, nm, D.ewtMonthlyDay), href: "/taxes/0619e", year: wy, periodNo: wm });
    else {
      const q = wm / 3;
      add({ id: `1601eq-${wy}-${wm}`, kind: "wht", form: "1601-EQ", title: "Quarterly EWT return", period: `Q${q} ${wy}`, due: iso(ny, nm, lastDayOf(ny, nm)), href: "/taxes/1601eq", year: wy, periodNo: q });
      // Form 2307 to each payee: within 20 days after the quarter closes.
      add({ id: `2307-${wy}-${q}`, kind: "wht", form: "2307", title: "Give 2307 certificates to payees", period: `Q${q} ${wy}`, due: iso(ny, nm, D.cert2307Day), href: "/taxes/2307", year: wy, periodNo: q });
    }
    // 1601-C compensation withholding: 10th of the next month (December: January 15).
    if (hasComp) add({ id: `1601c-${wy}-${wm}`, kind: "wht", form: "1601-C", title: "Compensation withholding", period: `${MON[wm - 1]} ${wy}`, due: iso(ny, nm, wm === 12 ? D.compDecemberDay : D.ewtMonthlyDay), href: "/taxes/1601c", year: wy, periodNo: wm });
  }
  // Annual information returns (calendar year before).
  for (let y = fy0; y <= ty; y++) {
    if (hasComp) add({ id: `1604c-${y - 1}`, kind: "wht", form: "1604-C", title: "Annual compensation alphalist", period: String(y - 1), due: iso(y, 1, 31), href: "/taxes/1601c", year: y - 1, periodNo: 0 });
    if (wht) add({ id: `1604e-${y - 1}`, kind: "wht", form: "1604-E", title: "Annual EWT information return", period: String(y - 1), due: iso(y, 3, 1), href: "/taxes/1601eq", year: y - 1, periodNo: 0 });
  }

  // A sole proprietor's income tax runs on the calendar year: 1701Q May 15, Aug 15, Nov 15; 1701 April 15 (T43).
  if (individual)
    for (let y = fy0; y <= ty; y++) {
      add({ id: `1701-${y - 1}`, kind: "itr", form: "1701", title: "Annual income tax return", period: String(y - 1), due: iso(y, 4, D.annualItrDay), href: "/taxes/1701q", year: y - 1, periodNo: 0 });
      [5, 8, 11].forEach((m, i) => add({ id: `1701q-${y}-${i + 1}`, kind: "itr", form: "1701Q", title: "Quarterly income tax", period: `Q${i + 1} ${y}`, due: iso(y, m, 15), href: "/taxes/1701q", year: y, periodNo: i + 1 }));
    }

  // VAT and income tax, on the accounting year's quarters. Start well before
  // `from`: the annual return lands four and a half months after year-end.
  const vatReg = isVatRegistered();
  const eight = incomeTaxRegime() === "eight";
  const books = typeof window !== "undefined" ? loadProfile().booksType : undefined;
  const looseLeaf = books === "loose-leaf" || books === "computerized";
  let { fy, q } = fiscalQuarterOf(plusDays(from, -200));
  for (let i = 0; i < 12; i++) {
    const r = fiscalQuarterRange(fy, q);
    if (r.from > to) break;
    const vat = plusDays(r.to, D.vatQuarterDays);
    if (vatReg) add({ id: `2550q-${fy}-${q}`, kind: "vat", form: "2550Q", title: "Quarterly VAT return", period: quarterLabel(fy, q), due: vat, href: "/taxes/2550q", year: fy, periodNo: q });
    // An 8% sole proprietor pays no percentage tax: the 8% is in lieu of it.
    else if (!eight) add({ id: `2551q-${fy}-${q}`, kind: "vat", form: "2551Q", title: "Quarterly percentage tax", period: quarterLabel(fy, q), due: vat, href: "/taxes/2551q", year: fy, periodNo: q });
    if (!individual) {
      if (q < 4) add({ id: `1702q-${fy}-${q}`, kind: "itr", form: "1702Q", title: "Quarterly income tax", period: quarterLabel(fy, q), due: plusDays(r.to, D.itQuarterDays), href: "/taxes/1702q", year: fy, periodNo: q });
      else {
        const [ey, em] = fiscalYearRange(fy).to.split("-").map(Number);
        const [dy, dm] = addMonths(ey, em, 4);
        add({ id: `1702-${fy}`, kind: "itr", form: "1702", title: "Annual income tax return", period: isFiscalYear() ? `FY${fy}` : String(fy), due: iso(dy, dm, D.annualItrDay), href: "/taxes/itr-annual", year: fy, periodNo: 0 });
      }
    }
    if (q === 4 && looseLeaf) {
      // Loose-leaf / computerized books: bind and submit within 15 days after year-end.
      add({ id: `books-${fy}`, kind: "itr", form: "Books", title: "Bind loose-leaf books for the year", period: isFiscalYear() ? `FY${fy}` : String(fy), due: plusDays(fiscalYearRange(fy).to, D.booksDays), href: "/reports/general-ledger", year: fy, periodNo: 0 });
    }
    if (q === 4) {
      fy++;
      q = 1;
    } else q++;
  }
  return out.sort((a, b) => a.date.localeCompare(b.date) || a.form.localeCompare(b.form));
}
