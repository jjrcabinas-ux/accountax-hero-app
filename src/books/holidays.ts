// Copied from the web app (src/lib/holidays.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Philippine non-working days, for moving a BIR deadline that lands on one to
 * the next working day (NIRC §6(A)-style practice; RMC on filing deadlines).
 * One table, kept here: regular holidays and the usual special non-working
 * days. Proclamations add or move a few each year — add them to EXTRA.
 */
const pad = (n: number) => String(n).padStart(2, "0");
const iso = (y: number, m: number, d: number) => `${y}-${pad(m)}-${pad(d)}`;

/** Easter Sunday (Gregorian, anonymous algorithm). */
function easter(y: number): [number, number] {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4, f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3);
  const h = (19 * a + b - d - g + 15) % 30, i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return [month, day];
}
const shift = (y: number, m: number, d: number, n: number) => {
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return t.toISOString().slice(0, 10);
};
/** Last Monday of August (National Heroes Day). */
function heroesDay(y: number) {
  const last = new Date(Date.UTC(y, 7, 31));
  const back = (last.getUTCDay() + 6) % 7;
  return iso(y, 8, 31 - back);
}

/** Proclaimed one-off days off, by year (yyyy-mm-dd). */
export const EXTRA: Record<number, string[]> = {};

export function phHolidays(y: number): Set<string> {
  const [em, ed] = easter(y);
  const fixed = [[1, 1], [4, 9], [5, 1], [6, 12], [8, 21], [11, 1], [11, 30], [12, 8], [12, 24], [12, 25], [12, 30], [12, 31]].map(([m, d]) => iso(y, m, d));
  return new Set([...fixed, shift(y, em, ed, -3), shift(y, em, ed, -2), shift(y, em, ed, -1), heroesDay(y), ...(EXTRA[y] ?? [])]);
}

/** The date itself if it's a working day, else the next one (weekends and holidays skipped). */
export function nextWorkingDay(date: string): string {
  let d = date;
  for (let i = 0; i < 10; i++) {
    const t = new Date(d + "T00:00:00Z");
    const dow = t.getUTCDay();
    if (dow !== 0 && dow !== 6 && !phHolidays(t.getUTCFullYear()).has(d)) return d;
    d = shift(t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate(), 1);
  }
  return d;
}
