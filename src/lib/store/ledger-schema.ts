import path from "node:path";
import { z } from "zod";

/**
 * The collections ledger: the record of which tweets the account saved, kept in `collections/`
 * beside the response archive. It is an original, not derived: a removal is an inference made on
 * one day from one walk, recorded with its evidence and never recomputed. `bird sync` writes it;
 * the index build reads it.
 *
 * Layout, one JSON record per line:
 *
 * - `<list>.jsonl`: one entry per save, in the list's own order, newest save first. A line's
 *   position is the save's position in the list.
 * - `<list>.walks.jsonl`: one record per walk of that list, in the order the walks closed.
 * - `follows.walks.jsonl`: one record per complete read of both follow lists, its `pages` naming
 *   the Following pages and the Followers pages of that read. A record is written only when both
 *   lists were read to the end, so the newest record is the current pair.
 */

/** The saved-tweet lists the ledger tracks. */
export enum LedgerList {
  Likes = "likes",
  Bookmarks = "bookmarks",
}

export enum SaveStatus {
  Present = "present",
  Removed = "removed",
}

export enum SaveEventType {
  Added = "added",
  Removed = "removed",
  Restored = "restored",
}

export enum WalkKind {
  /** From the top of the list until it reaches saves the ledger already holds. */
  Head = "head",
  /** The whole list, top to end. */
  Full = "full",
}

/**
 * An archived response, named by its path under `archive/` without the `.json.gz` suffix, such as
 * `2026/09/08/2026-09-08T14-02-11-114Z-Likes-ab12cd34`.
 */
const ResponseRefSchema = z.string().min(1);

const TimestampSchema = z.iso.datetime();

/** A page showed the save: for the first time (`added`), or again after a removal (`restored`). */
const SightingEventSchema = z.object({
  type: z.enum([SaveEventType.Added, SaveEventType.Restored]),
  at: TimestampSchema,
  response: ResponseRefSchema,
});

/** A walk proved the save had left the list. `why` says what is known of the reason. */
const RemovalEventSchema = z.object({
  type: z.literal(SaveEventType.Removed),
  at: TimestampSchema,
  /** The `id` of the walk record whose pages prove the removal. */
  walk: z.string().min(1),
  why: z.string().optional(),
});

export const SaveEventSchema = z.discriminatedUnion("type", [
  SightingEventSchema,
  RemovalEventSchema,
]);
export type SaveEvent = z.output<typeof SaveEventSchema>;

/** One save: a tweet in one list, with its history. */
export const LedgerEntrySchema = z.object({
  tweetId: z.string().regex(/^\d+$/),
  status: z.enum(SaveStatus),
  /** When a page first showed the save; an observation time, not when the tweet was saved. */
  firstSeen: TimestampSchema,
  /**
   * The `sortIndex` of the save's timeline entry, as Twitter sent it. For a bookmark,
   * `sortIndex >> 20` is the save time in Unix milliseconds; a like's says nothing about time.
   */
  sortIndex: z.string().regex(/^\d+$/).optional(),
  /** Oldest first. */
  events: z.array(SaveEventSchema),
});
export type LedgerEntry = z.output<typeof LedgerEntrySchema>;

/** One walk down a list: the pages it read, in the order it read them, and how it ended. */
export const LedgerWalkSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(WalkKind),
  pages: z.array(ResponseRefSchema),
  /** How the walk ended, in words. */
  ended: z.string(),
});
export type LedgerWalk = z.output<typeof LedgerWalkSchema>;

function ledgerDir(storeDir: string): string {
  return path.join(storeDir, "collections");
}

export function ledgerEntriesFile(storeDir: string, list: LedgerList): string {
  return path.join(ledgerDir(storeDir), `${list}.jsonl`);
}

export function ledgerWalksFile(storeDir: string, list: LedgerList): string {
  return path.join(ledgerDir(storeDir), `${list}.walks.jsonl`);
}

export function followWalksFile(storeDir: string): string {
  return path.join(ledgerDir(storeDir), "follows.walks.jsonl");
}
