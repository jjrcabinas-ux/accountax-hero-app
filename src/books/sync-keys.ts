// Copied from the web app (src/lib/sync-keys.ts) by scripts/sync-books.mjs — edit it there, not here.
/** Collections that sync. Keys match the ath:* keys each store saves under.
 * "meta" holds singleton records (the tax/business profile) — same machinery.
 * Kept in its own module so lib/store.ts can use it without importing sync.ts. */
export const SYNCED = ["invoices", "expenses", "purchaseOrders", "customers", "suppliers", "products", "journal", "assets", "coa", "pos", "tax", "meta"] as const;
export type SyncedKey = (typeof SYNCED)[number];
