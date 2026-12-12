// Copied from the web app (src/lib/attachment-types.ts) by scripts/sync-books.mjs — edit it there, not here.
/*
 * Attachments (PRD AR-05, AP-06, TAX-06; T49): what a record keeps about each
 * file it carries. The file itself lives in its own Firestore collection
 * (lib/attachments.ts), so the books stay small and the flags below can be
 * worked out offline from the records alone.
 */
export type AttachmentKind = "2307" | "invoice" | "filing" | "other";
export type AttachmentRef = { id: string; name: string; mime: string; size: number; kind: AttachmentKind; at: number };

/** Which file collection a record's attachments live in — one per side, so each role reads only its own. */
export type FileStore = "salesFiles" | "purchaseFiles" | "taxFiles";
export const FILE_STORES: FileStore[] = ["salesFiles", "purchaseFiles", "taxFiles"];

export const hasAttachment = (r: { attachments?: AttachmentRef[] } | null | undefined, kind?: AttachmentKind) => !!r?.attachments?.some((a) => !kind || a.kind === kind);
