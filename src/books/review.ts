// Copied from the web app (src/lib/review.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * The review workflow (Technical Design §5). When it is on, what AR and AP
 * staff save goes to the Review queue instead of straight into the books; the
 * owner or the accountant posts it, or returns it with a note.
 *
 * The switch is one record in the synced meta store, "review-workflow". The
 * server turns it on when the first AR or AP member joins a business
 * (api/team); the owner (or accountant) can switch it off in Settings › Team.
 * No record means off, so a business without staff works exactly as before.
 * firestore.rules reads the same record to hold AR/AP to draft and review.
 */

import { Rec, firmRole, queuePush, stampChanged, userEmail } from "@/books/sync";
import * as books from "@/books/store";
import { stateOf, type Stateful } from "@/books/record-state";

export const REVIEW_ID = "review-workflow";
const META_KEY = "ath:meta";

function readMeta(): Rec[] {
  try {
    const v = JSON.parse(books.getItem(META_KEY) || "[]");
    return Array.isArray(v) ? (v as Rec[]) : [];
  } catch {
    return [];
  }
}

/** Whether AR/AP saves go to the Review queue in the open business. */
export function reviewWorkflowOn(): boolean {
  const r = readMeta().find((x) => x?.id === REVIEW_ID);
  return r?.on === true;
}

/** The owner's or accountant's switch (Settings › Team). */
export function setReviewWorkflow(on: boolean) {
  if (typeof window === "undefined") return;
  const others = readMeta().filter((x) => x?.id !== REVIEW_ID);
  const stamped = stampChanged("meta", [...others, { id: REVIEW_ID, on }] as Rec[]);
  books.setItem(META_KEY, JSON.stringify(stamped));
  queuePush("meta", stamped);
}

/** Staff whose saves are reviewed: Accounts receivable and Accounts payable. */
export const isReviewedRole = () => {
  const r = firmRole();
  return r === "ar" || r === "ap";
};

/** What AR/AP may still change on a posted document while the workflow is on (mirrors firestore.rules). */
const POSTED_EDITABLE = ["status", "sentAt", "sentLog"] as const;
type WithPayments = Stateful & { payments?: (Stateful & { id: string })[] };

/**
 * Applied by upsertInvoice / upsertExpense to every save. For AR/AP staff
 * with the workflow on:
 *  - a new document, or one still in draft or review, is submitted for review
 *    (a returned draft goes back with the reviewer's note cleared);
 *  - a posted document stays posted. New collections or payments on it are
 *    added for review (T11); payments already on it stay exactly as they
 *    were; only its "sent" stamps may change. Any other edit is dropped here,
 *    because the rules would refuse it and a refused record holds up the
 *    sync of others.
 * Everyone else's saves are untouched, so they post as before.
 */
export function submissionFor<T extends WithPayments>(rec: T, prev: T | null | undefined): T {
  if (!isReviewedRole() || !reviewWorkflowOn()) return rec;
  const who = userEmail() ?? "";
  if (prev && stateOf(prev) === "posted") {
    const kept: Record<string, unknown> = { ...prev };
    for (const k of POSTED_EDITABLE) if (k in rec) kept[k] = (rec as Record<string, unknown>)[k];
    const had = prev.payments ?? [];
    const known = new Set(had.map((p) => p.id));
    const added = (rec.payments ?? []).filter((p) => !known.has(p.id)).slice(0, 3);
    if ("payments" in prev || added.length) kept.payments = [...had, ...added.map((p) => ({ ...p, state: "review", submittedBy: who }))];
    return kept as T;
  }
  return { ...rec, state: "review", submittedBy: who || rec.submittedBy || "", reviewNote: "" };
}
