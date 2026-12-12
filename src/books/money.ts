// Copied from the web app (src/lib/money.ts) by scripts/sync-books.mjs — edit it there, not here.
/**
 * The one peso format: "₱12,345.00", and "−₱1,200.00" for a negative (the
 * sign before the symbol, as the newer reports already showed it). Every
 * module that used to keep its own copy now re-exports this one.
 */
export const peso = (n: number) => {
  const v = Number(n) || 0;
  const s = "₱" + Math.abs(v).toLocaleString("en-PH", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v < 0 && s !== "₱0.00" ? "−" + s : s;
};
