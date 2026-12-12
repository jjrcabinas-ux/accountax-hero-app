// Copied from the web app (src/lib/record-state.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Where a source document stands (Technical Design §3 and §5):
 *
 *   draft   being written; counts for nothing
 *   review  submitted by AR/AP staff, waiting for the owner or accountant
 *   posted  in the books: journals, ledger, reports and BIR returns
 *   void    kept in the register with its number, counts for nothing
 *
 * Invoices, bills and journal entries carry it. A record written before
 * states existed has none and reads as posted (or void, for an invoice voided
 * the old way), so nothing already in the books moves. Only posted records
 * reach the books, reports and returns; lists and editors show every state.
 */
export type RecordState = "draft" | "review" | "posted" | "void";
export const RECORD_STATES: readonly RecordState[] = ["draft", "review", "posted", "void"];

/** Fields every stateful record may carry. */
export type Stateful = {
  state?: RecordState;
  /** Email of whoever submitted it for review. */
  submittedBy?: string;
  /** Email of whoever posted it, and when (ISO). */
  postedBy?: string;
  postedAt?: string;
  /** Why the reviewer sent it back. */
  reviewNote?: string;
  /** Older invoices mark a void this way. */
  voided?: boolean;
  /** When and by whom it was voided (T35). */
  voidedAt?: string;
  voidedBy?: string;
};

export const stateOf = (r: Stateful): RecordState => (r.voided ? "void" : r.state ?? "posted");
export const isPosted = (r: Stateful) => stateOf(r) === "posted";
/**
 * PRD §7 "No deletion after posting" (T35): only a draft or a record waiting
 * for review may be deleted. A posted one is voided instead — it keeps its
 * number and stays in the register, and counts for nothing.
 */
export const canDeleteRecord = (r: Stateful) => {
  const s = stateOf(r);
  return s === "draft" || s === "review";
};
/** The fields that void a record (or a payment on one). */
export const voidStamp = (by?: string) => ({ state: "void" as const, voided: true, voidedAt: new Date().toISOString(), ...(by ? { voidedBy: by } : {}) });

export const STATE_LABEL: Record<RecordState, string> = { draft: "Draft", review: "For review", posted: "Posted", void: "Void" };

/**
 * The list badge for a document that isn't simply posted: void, waiting for
 * review, a draft, or a draft the reviewer sent back. Null when posted, so the
 * usual Paid / Open / Overdue badge shows.
 */
export function stateBadge(r: Stateful): { label: string; tone: "green" | "amber" | "red" | "slate" } | null {
  const s = stateOf(r);
  if (s === "void") return { label: "Void", tone: "slate" };
  if (s === "review") return { label: "For review", tone: "amber" };
  if (s === "draft") return r.reviewNote ? { label: "Returned", tone: "red" } : { label: "Draft", tone: "slate" };
  return null;
}
