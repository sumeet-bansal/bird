import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import { writeFileDurable, writeJsonDurable } from "../store/files.js";
import { readFollowReads, readLedgerEntries, readLedgerWalks } from "../store/ledger-read.js";
import {
  followWalksFile,
  type LedgerEntry,
  ledgerEntriesFile,
  LedgerList,
  type LedgerWalk,
  ledgerWalksFile,
  type SaveEvent,
  SaveEventType,
  SaveStatus,
} from "../store/ledger-schema.js";
import type { StorePaths } from "../store/location.js";
import { type RemovalWhy, SAVE_LISTS } from "./lists.js";

/**
 * The collections ledger as a sync run changes it. A sighting or a removal is decided by a pure
 * function over one entry; `Ledger` holds both lists' entries while a run works and writes a
 * changed list back whole.
 */

type RemovalEvent = Extract<SaveEvent, { type: SaveEventType.Removed }>;

/** One save as a list page showed it. */
export type Sighting = {
  tweetId: string;
  at: string;
  /** The page's archive record. */
  response: string;
  /** The entry's sort index as Twitter sent it. */
  sortIndex: string | null;
  /** The save's rank as far as the page tells; null when it gives none. */
  rank: string | null;
};

function isBefore(a: string, b: string): boolean {
  return Date.parse(a) < Date.parse(b);
}

function lastRemoval(entry: LedgerEntry): RemovalEvent | undefined {
  return entry.events.findLast((event) => event.type === SaveEventType.Removed);
}

/**
 * A save's rank in its list, null when the ledger has none. A bookmark's sort index is its own
 * rank. A like's sort index ranks nothing, so its rank is the one its page gave.
 */
export function rankOf(list: LedgerList, entry: LedgerEntry): string | null {
  switch (list) {
    case LedgerList.Bookmarks:
      return entry.sortIndex ?? null;
    case LedgerList.Likes:
      return entry.rank ?? null;
  }
}

/**
 * The entry after a sighting. A new save enters as added. A removed save seen after its removal
 * is restored. A bookmark whose own rank rose was saved again, and is recorded as added again.
 * Applying the same sighting twice changes nothing the second time.
 */
export function applySighting(
  list: LedgerList,
  entry: LedgerEntry | undefined,
  seen: Sighting,
): LedgerEntry {
  const added = { type: SaveEventType.Added as const, at: seen.at, response: seen.response };
  // A like's page rank is kept apart from its sort index; a bookmark's sort index is its rank.
  const ranks = (() => {
    const sortIndex = seen.sortIndex === null ? {} : { sortIndex: seen.sortIndex };
    switch (list) {
      case LedgerList.Bookmarks:
        return sortIndex;
      case LedgerList.Likes:
        return { ...sortIndex, ...(seen.rank === null ? {} : { rank: seen.rank }) };
    }
  })();
  if (!entry) {
    return {
      tweetId: seen.tweetId,
      status: SaveStatus.Present,
      firstSeen: seen.at,
      lastSeen: seen.at,
      ...ranks,
      events: [added],
    };
  }
  const newest = !isBefore(seen.at, entry.lastSeen);
  const base: LedgerEntry = {
    ...entry,
    firstSeen: isBefore(seen.at, entry.firstSeen) ? seen.at : entry.firstSeen,
    lastSeen: newest ? seen.at : entry.lastSeen,
    ...(newest ? ranks : {}),
  };
  switch (entry.status) {
    case SaveStatus.Removed: {
      const removal = lastRemoval(entry);
      if (removal && !isBefore(removal.at, seen.at)) {
        return base;
      }
      return {
        ...base,
        status: SaveStatus.Present,
        events: [
          ...entry.events,
          { type: SaveEventType.Restored, at: seen.at, response: seen.response },
        ],
      };
    }
    case SaveStatus.Present: {
      const before = rankOf(LedgerList.Bookmarks, entry);
      const savedAgain =
        list === LedgerList.Bookmarks &&
        newest &&
        seen.sortIndex !== null &&
        before !== null &&
        BigInt(seen.sortIndex) > BigInt(before) &&
        !entry.events.some(
          (event) => event.type !== SaveEventType.Removed && event.response === seen.response,
        );
      return savedAgain ? { ...base, events: [...entry.events, added] } : base;
    }
  }
}

/** The entry after `walk` removed it at `at`. A removal the same walk already made stands as it is. */
export function applyRemoval(
  entry: LedgerEntry,
  removal: { at: string; walk: string },
): LedgerEntry {
  if (lastRemoval(entry)?.walk === removal.walk) {
    return entry;
  }
  return {
    ...entry,
    status: SaveStatus.Removed,
    events: [...entry.events, { type: SaveEventType.Removed, at: removal.at, walk: removal.walk }],
  };
}

/** The entry with the reason beside its latest removal, from an embed answer fetched after it. */
export function applyRemovalWhy(entry: LedgerEntry, why: RemovalWhy): LedgerEntry {
  const index = entry.events.findLastIndex((event) => event.type === SaveEventType.Removed);
  return {
    ...entry,
    events: entry.events.map((event, at) =>
      at === index && event.type === SaveEventType.Removed ? { ...event, why } : event,
    ),
  };
}

/** A removed save whose removal has no reason beside it yet. */
export function awaitsRemovalWhy(entry: LedgerEntry): boolean {
  switch (entry.status) {
    case SaveStatus.Present:
      return false;
    case SaveStatus.Removed:
      return lastRemoval(entry)?.why === undefined;
  }
}

function writeLines(file: string, records: readonly unknown[]): void {
  writeFileDurable(file, records.map((record) => `${JSON.stringify(record)}\n`).join(""));
}

type Held = { entry: LedgerEntry; order: number };

/** The entries of both save lists while a run works on them. */
export class Ledger {
  private readonly lists: Map<LedgerList, Map<string, Held>>;
  private readonly dirty = new Set<LedgerList>();
  private order = 0;

  constructor(private readonly paths: StorePaths) {
    this.lists = new Map(
      SAVE_LISTS.map((list) => [
        list,
        new Map(
          readLedgerEntries(paths.root, list).map((entry) => [
            entry.tweetId,
            { entry, order: this.order++ },
          ]),
        ),
      ]),
    );
  }

  private held(list: LedgerList): Map<string, Held> {
    const held = this.lists.get(list);
    if (!held) {
      throw new Error(`no such list: ${list}`);
    }
    return held;
  }

  get(list: LedgerList, tweetId: string): LedgerEntry | undefined {
    return this.held(list).get(tweetId)?.entry;
  }

  /**
   * A list's entries in list order, highest first: by rank, then entries without one in the
   * order the file held them. Entries that share a rank, as the likes of one page do, keep the
   * order they were shown in.
   */
  entries(list: LedgerList): LedgerEntry[] {
    const held = [...this.held(list).values()].toSorted((a, b) => {
      const [rankA, rankB] = [rankOf(list, a.entry), rankOf(list, b.entry)];
      if (rankA === null || rankB === null) {
        return rankA === rankB ? a.order - b.order : rankA === null ? 1 : -1;
      }
      const byRank = BigInt(rankB) - BigInt(rankA);
      return byRank === 0n ? a.order - b.order : byRank > 0n ? 1 : -1;
    });
    return held.map((item) => item.entry);
  }

  /** Whether the ledger holds the save as present. */
  holds(list: LedgerList, tweetId: string): boolean {
    return this.get(list, tweetId)?.status === SaveStatus.Present;
  }

  /** Replaces an entry where it stands in the list; a new one goes last. */
  put(list: LedgerList, entry: LedgerEntry): void {
    const held = this.held(list);
    held.set(entry.tweetId, { entry, order: held.get(entry.tweetId)?.order ?? this.order++ });
    this.dirty.add(list);
  }

  /** Enters a sighting. Saves sighted in turn stand in that turn where their ranks tie. */
  sight(list: LedgerList, seen: Sighting): void {
    const entry = applySighting(list, this.get(list, seen.tweetId), seen);
    this.held(list).set(entry.tweetId, { entry, order: this.order++ });
    this.dirty.add(list);
  }

  /** Writes every changed list back whole. */
  flush(): void {
    for (const list of this.dirty) {
      writeLines(ledgerEntriesFile(this.paths.root, list), this.entries(list));
    }
    this.dirty.clear();
  }
}

function appendWalk(file: string, walks: readonly LedgerWalk[], walk: LedgerWalk): void {
  // A run killed after this write records the walk again when it closes it again.
  if (!walks.some((existing) => existing.id === walk.id)) {
    writeLines(file, [...walks, walk]);
  }
}

export function recordClosedWalk(paths: StorePaths, list: LedgerList, walk: LedgerWalk): void {
  appendWalk(ledgerWalksFile(paths.root, list), readLedgerWalks(paths.root, list), walk);
}

export function recordFollowRead(paths: StorePaths, walk: LedgerWalk): void {
  appendWalk(followWalksFile(paths.root), readFollowReads(paths.root), walk);
}

/** `<name>-<start time>`, the time to the second with its colons as dashes. */
export function walkId(name: string, startedAt: Date): string {
  return `${name}-${startedAt.toISOString().slice(0, 19).replaceAll(":", "-")}`;
}

/** The account the store belongs to, written by the first run's account check. */
const AccountRecordSchema = z.object({ userId: z.string().regex(/^\d+$/), username: z.string() });
export type AccountRecord = z.output<typeof AccountRecordSchema>;

export function readAccount(paths: StorePaths): AccountRecord | undefined {
  if (!existsSync(paths.account)) {
    return undefined;
  }
  return AccountRecordSchema.parse(JSON.parse(readFileSync(paths.account, "utf8")));
}

/** Throws, writing nothing, when the id isn't one: every later run would fail to read it. */
export function writeAccount(paths: StorePaths, account: AccountRecord): void {
  writeJsonDurable(paths.account, AccountRecordSchema.parse(account));
}
