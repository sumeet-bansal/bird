import { describe, expect, it } from "bun:test";
import path from "node:path";
import {
  followWalksFile,
  type LedgerEntry,
  LedgerEntrySchema,
  ledgerEntriesFile,
  LedgerList,
  type LedgerWalk,
  LedgerWalkSchema,
  ledgerWalksFile,
  type SaveEvent,
  SaveEventSchema,
  SaveEventType,
  SaveStatus,
  WalkKind,
} from "../src/lib/store/ledger-schema.js";

const removedEntry = {
  tweetId: "1000000000000000001",
  status: "removed",
  firstSeen: "2026-09-08T14:02:11Z",
  lastSeen: "2026-12-19T16:31:05Z",
  sortIndex: "1800000000000000000",
  events: [
    { type: "added", at: "2026-09-08T14:02:11Z", response: "2026/09/08/14-02-11-Likes-ab12cd34" },
    {
      type: "removed",
      at: "2026-12-20T16:40:00Z",
      walk: "likes-2026-12-20T16-31-05",
      why: "still served, so unliked",
    },
  ],
};

const fullWalk = {
  id: "likes-2026-12-20T16-31-05",
  kind: "full",
  pages: ["2026/12/20/16-31-05-Likes-0a1b2c3d", "2026/12/20/16-31-36-Likes-4e5f6a7b"],
  ended: "reached the list's end; head re-read",
  startedAt: "2026-12-20T16:31:05Z",
  closedAt: "2026-12-20T16:40:00Z",
};

describe("collections ledger schemas", () => {
  it("reads an entry with its added and removed events", () => {
    const entry: LedgerEntry = LedgerEntrySchema.parse(removedEntry);
    expect(entry.status).toBe(SaveStatus.Removed);
    expect(entry.events.map((event: SaveEvent) => event.type)).toEqual([
      SaveEventType.Added,
      SaveEventType.Removed,
    ]);
    expect(JSON.parse(JSON.stringify(entry))).toEqual(removedEntry);
  });

  it("reads a restored event, a removal with no stated reason, and an entry with no sort index", () => {
    const { sortIndex: _sortIndex, ...withoutSortIndex } = removedEntry;
    const entry = LedgerEntrySchema.parse({
      ...withoutSortIndex,
      status: "present",
      events: [
        { type: "removed", at: "2026-12-20T16:40:00.000Z", walk: "likes-2026-12-20T16-31-05" },
        {
          type: "restored",
          at: "2026-12-21T09:00:00Z",
          response: "2026/12/21/09-00-00-Likes-0000aaaa",
        },
      ],
    });
    expect(entry.status).toBe(SaveStatus.Present);
    expect(entry.sortIndex).toBeUndefined();
    expect(entry.events.map((event) => event.type)).toEqual([
      SaveEventType.Removed,
      SaveEventType.Restored,
    ]);
  });

  it("reads a walk record", () => {
    const walk: LedgerWalk = LedgerWalkSchema.parse(fullWalk);
    expect(walk.kind).toBe(WalkKind.Full);
    expect(walk.pages).toHaveLength(2);
    expect(LedgerWalkSchema.parse({ ...fullWalk, kind: "head" }).kind).toBe(WalkKind.Head);
  });

  it("rejects records outside the shapes", () => {
    const invalidEntries = [
      { ...removedEntry, status: "gone" },
      { ...removedEntry, tweetId: "not-an-id" },
      { ...removedEntry, firstSeen: "yesterday" },
      { ...removedEntry, sortIndex: 1800000000000000000 },
      { ...removedEntry, lastSeen: undefined },
      { ...removedEntry, rank: "-1" },
      { ...removedEntry, events: [{ type: "moved", at: "2026-09-08T14:02:11Z" }] },
    ];
    for (const invalid of invalidEntries) {
      expect(LedgerEntrySchema.safeParse(invalid).success).toBe(false);
    }
    const invalidEvents = [
      { type: "added", at: "2026-09-08T14:02:11Z" },
      { type: "removed", at: "2026-09-08T14:02:11Z", response: "2026/09/08/a-Likes-ab12cd34" },
    ];
    for (const invalid of invalidEvents) {
      expect(SaveEventSchema.safeParse(invalid).success).toBe(false);
    }
    expect(LedgerWalkSchema.safeParse({ ...fullWalk, kind: "partial" }).success).toBe(false);
    expect(LedgerWalkSchema.safeParse({ ...fullWalk, pages: "all" }).success).toBe(false);
  });

  it("places each list's entries and walks, and the follow reads, under collections/", () => {
    const store = path.join("store", "dir");
    expect(ledgerEntriesFile(store, LedgerList.Likes)).toBe(
      path.join(store, "collections", "likes.jsonl"),
    );
    expect(ledgerWalksFile(store, LedgerList.Bookmarks)).toBe(
      path.join(store, "collections", "bookmarks.walks.jsonl"),
    );
    expect(followWalksFile(store)).toBe(path.join(store, "collections", "follows.walks.jsonl"));
  });
});
