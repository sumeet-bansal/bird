import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import {
  type LedgerEntry,
  LedgerEntrySchema,
  ledgerEntriesFile,
  LedgerList,
  SaveEventType,
  SaveStatus,
} from "../src/lib/store/ledger-schema.js";
import { storePaths } from "../src/lib/store/location.js";
import {
  applyRemoval,
  applyRemovalWhy,
  applySighting,
  awaitsRemovalWhy,
  Ledger,
  rankOf,
  type Sighting,
} from "../src/lib/sync/ledger.js";
import { likeCursorRank, PageProblem, readListPage } from "../src/lib/sync/list-page.js";
import { FollowListName, RemovalWhy } from "../src/lib/sync/lists.js";
import { bookmarkRank, likesCursor, pageBody, recorded, tempStore, tid } from "./sync-fixtures.js";

const seen = (n: number, at: string, more: Partial<Sighting> = {}): Sighting => ({
  tweetId: tid(n),
  at,
  response: `response-at-${at}`,
  sortIndex: "100",
  rank: "100",
  ...more,
});

describe("a ledger entry", () => {
  const first = applySighting(LedgerList.Bookmarks, undefined, seen(1, "2026-03-01T10:00:00.000Z"));

  it("enters as added, with the page as its evidence", () => {
    expect(first).toEqual({
      tweetId: tid(1),
      status: SaveStatus.Present,
      firstSeen: "2026-03-01T10:00:00.000Z",
      lastSeen: "2026-03-01T10:00:00.000Z",
      sortIndex: "100",
      events: [
        {
          type: SaveEventType.Added,
          at: "2026-03-01T10:00:00.000Z",
          response: "response-at-2026-03-01T10:00:00.000Z",
        },
      ],
    });
    expect(LedgerEntrySchema.safeParse(first).success).toBe(true);
  });

  it("moves its last sighting forward and gains no event when seen again", () => {
    const again = applySighting(LedgerList.Bookmarks, first, seen(1, "2026-03-02T10:00:00.000Z"));
    expect(again.lastSeen).toBe("2026-03-02T10:00:00.000Z");
    expect(again.events).toHaveLength(1);
    expect(applySighting(LedgerList.Bookmarks, again, seen(1, "2026-03-02T10:00:00.000Z"))).toEqual(
      again,
    );
  });

  it("is removed once by a walk, and restored by a later sighting", () => {
    const removal = { at: "2026-03-03T10:00:00.000Z", walk: "bookmarks-2026-03-03T09-00-00" };
    const removed = applyRemoval(first, removal);
    expect(removed.status).toBe(SaveStatus.Removed);
    expect(applyRemoval(removed, removal)).toBe(removed);
    expect(awaitsRemovalWhy(removed)).toBe(true);

    const explained = applyRemovalWhy(removed, RemovalWhy.Gone);
    expect(explained.events.at(-1)).toMatchObject({ walk: removal.walk, why: "gone from Twitter" });
    expect(awaitsRemovalWhy(explained)).toBe(false);

    const stale = applySighting(
      LedgerList.Bookmarks,
      explained,
      seen(1, "2026-03-02T10:00:00.000Z"),
    );
    expect(stale.status).toBe(SaveStatus.Removed);

    const restored = applySighting(
      LedgerList.Bookmarks,
      explained,
      seen(1, "2026-03-04T10:00:00.000Z"),
    );
    expect(restored.status).toBe(SaveStatus.Present);
    expect(restored.events.map((event) => event.type)).toEqual([
      SaveEventType.Added,
      SaveEventType.Removed,
      SaveEventType.Restored,
    ]);
  });

  it("records a bookmark saved again, which rises in its list, as added again", () => {
    const again = applySighting(
      LedgerList.Bookmarks,
      first,
      seen(1, "2026-03-05T10:00:00.000Z", { sortIndex: "200", rank: "200" }),
    );
    expect(again.sortIndex).toBe("200");
    expect(again.events.map((event) => event.type)).toEqual([
      SaveEventType.Added,
      SaveEventType.Added,
    ]);
  });

  it("keeps a like's sort index as Twitter sent it and its rank beside it", () => {
    const like = applySighting(
      LedgerList.Likes,
      undefined,
      seen(1, "2026-03-01T10:00:00.000Z", { sortIndex: "7", rank: "500" }),
    );
    expect(like.sortIndex).toBe("7");
    expect(rankOf(LedgerList.Likes, like)).toBe("500");
    // A page lower in a later fetch gives a new counter and a new floor, and no event.
    const later = applySighting(
      LedgerList.Likes,
      like,
      seen(1, "2026-03-02T10:00:00.000Z", { sortIndex: "9", rank: "400" }),
    );
    expect(later.events).toHaveLength(1);
    expect(rankOf(LedgerList.Likes, later)).toBe("400");
    expect(rankOf(LedgerList.Likes, { ...like, rank: undefined })).toBeNull();
  });
});

describe("the ledger on disk", () => {
  let root: string;

  beforeEach(() => {
    root = tempStore();
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("writes a list one entry per line in list order, and reads it back", () => {
    const ledger = new Ledger(storePaths(root));
    const at = "2026-03-01T10:00:00.000Z";
    ledger.sight(LedgerList.Bookmarks, seen(2, at, { sortIndex: "200" }));
    ledger.sight(LedgerList.Bookmarks, seen(1, at, { sortIndex: "300" }));
    ledger.sight(LedgerList.Bookmarks, seen(3, at, { sortIndex: "100" }));
    ledger.flush();

    const lines = readFileSync(ledgerEntriesFile(root, LedgerList.Bookmarks), "utf8")
      .trimEnd()
      .split("\n");
    const entries = lines.map((line): unknown => JSON.parse(line));
    expect(entries.map((entry) => LedgerEntrySchema.parse(entry).tweetId)).toEqual([
      tid(1),
      tid(2),
      tid(3),
    ]);
    expect(new Ledger(storePaths(root)).entries(LedgerList.Bookmarks)).toEqual(
      ledger.entries(LedgerList.Bookmarks),
    );
  });

  it("keeps a page's likes in the order shown when one of them is removed", () => {
    const at = "2026-03-01T10:00:00.000Z";
    const ledger = new Ledger(storePaths(root));
    for (const n of [1, 2, 3]) {
      ledger.sight(LedgerList.Likes, seen(n, at, { rank: "400" }));
    }
    const entry = ledger.get(LedgerList.Likes, tid(1));
    expect(entry).toBeDefined();
    if (entry) {
      ledger.put(LedgerList.Likes, applyRemoval(entry, { at, walk: "invented-walk" }));
    }
    expect(ledger.entries(LedgerList.Likes).map((one) => one.tweetId)).toEqual([1, 2, 3].map(tid));
  });

  it("orders likes by page rank, a page's likes as shown, and unranked entries after them as filed", () => {
    const at = "2026-03-01T10:00:00.000Z";
    const unranked = (n: number): LedgerEntry => ({
      tweetId: tid(n),
      status: SaveStatus.Present,
      firstSeen: at,
      lastSeen: at,
      sortIndex: String(n),
      events: [{ type: SaveEventType.Added, at, response: "r" }],
    });
    const ledger = new Ledger(storePaths(root));
    ledger.put(LedgerList.Likes, unranked(8));
    ledger.put(LedgerList.Likes, unranked(9));
    ledger.sight(LedgerList.Likes, seen(3, at, { rank: "400" }));
    ledger.sight(LedgerList.Likes, seen(4, at, { rank: "400" }));
    ledger.sight(LedgerList.Likes, seen(1, at, { rank: "500" }));
    ledger.sight(LedgerList.Likes, seen(2, at, { rank: "500" }));

    expect(ledger.entries(LedgerList.Likes).map((entry) => entry.tweetId)).toEqual(
      [1, 2, 3, 4, 8, 9].map(tid),
    );
  });
});

describe("a list page read from its archive record", () => {
  it("reads a bookmark's rank from its own sort index", () => {
    const page = recorded(LedgerList.Bookmarks, "p", "c0", {
      ids: [tid(1), tid(2)],
      sortIndexes: [
        bookmarkRank("2026-02-02T00:00:00.000Z"),
        bookmarkRank("2026-02-01T00:00:00.000Z"),
      ],
      bottom: "c1",
    });
    expect(page).toMatchObject({
      requestCursor: "c0",
      problem: undefined,
      bottomCursor: "c1",
      floor: bookmarkRank("2026-02-01T00:00:00.000Z"),
    });
    expect(page.items.map((item) => item.id)).toEqual([tid(1), tid(2)]);
  });

  it("reads a like's rank from the page's bottom cursor, not its per-fetch counter", () => {
    const page = recorded(LedgerList.Likes, "p", null, {
      ids: [tid(1), tid(2)],
      bottom: likesCursor(777),
    });
    expect(page.requestCursor).toBeNull();
    expect(page.items).toEqual([
      { id: tid(1), sortIndex: "9000", rank: "0000000000000000777" },
      { id: tid(2), sortIndex: "8999", rank: "0000000000000000777" },
    ]);
    expect(page.floor).toBe("0000000000000000777");
  });

  it.each([
    ["repeats", 777],
    ["leads back up from", 778],
  ])("gives no rank when a Likes page's cursor %s the one it was asked with", (_name, bottom) => {
    const page = recorded(LedgerList.Likes, "p", likesCursor(777), {
      ids: [tid(1)],
      bottom: likesCursor(bottom),
    });
    expect(page.items[0]?.rank).toBeNull();
    expect(page.floor).toBeNull();
  });

  it("gives no rank when a Likes cursor has another shape", () => {
    expect(likeCursorRank("not-a-thrift-cursor")).toBeNull();
    expect(likeCursorRank("")).toBeNull();
    const page = recorded(LedgerList.Likes, "p", null, { ids: [tid(1)], bottom: "opaque" });
    expect(page.items[0]?.rank).toBeNull();
    expect(page.problem).toBeUndefined();
  });

  it.each([
    ["an HTTP error", { status: 429 }, PageProblem.HttpStatus],
    ["GraphQL errors", { errors: [{ message: "invented" }] }, PageProblem.GraphqlErrors],
    ["an entry it can't read", { brokenEntry: true }, PageProblem.SkippedEntry],
  ])("is not coverage with %s", (_name, fault, problem) => {
    expect(
      recorded(LedgerList.Bookmarks, "p", null, { ids: [tid(1)], bottom: "c1", ...fault }).problem,
    ).toBe(problem);
  });

  it("is not coverage when the body is no timeline, or the record is another operation's", () => {
    const base = {
      archivedAt: "2026-03-01T12:00:00.000Z",
      method: "GET",
      status: 200,
      rateLimit: {},
    };
    const url = "https://x.com/i/api/graphql/q/Bookmarks?variables=%7B%7D";
    const page = recorded(LedgerList.Bookmarks, "p", null, { ids: [tid(1)], bottom: "c1" });
    expect(page.problem).toBeUndefined();

    expect(readListPage(LedgerList.Bookmarks, "p", { ...base, url, body: "<html>" }).problem).toBe(
      PageProblem.NotJson,
    );
    expect(
      readListPage(LedgerList.Bookmarks, "p", { ...base, url, body: '{"data":{}}' }).problem,
    ).toBe(PageProblem.NoTimeline);
    expect(readListPage(LedgerList.Likes, "p", { ...base, url, body: '{"data":{}}' }).problem).toBe(
      PageProblem.UnreadableRequest,
    );
  });

  it("marks Twitter's terminal follow-list cursor", () => {
    const following = { ids: [tid(1)], bottom: "0|5" };
    const page = recorded(FollowListName.Following, "p", "1|5", following);
    expect(page.terminalCursor).toBe(true);
    expect(page.items[0]?.id).toBe(tid(1));
  });

  it("reads a page of the v1.1 followers list", () => {
    const page = recorded(FollowListName.Followers, "p", "55", { ids: [tid(1)], bottom: "44" });
    expect(page).toMatchObject({ requestCursor: "55", bottomCursor: "44", terminalCursor: false });
    expect(page.items.map((item) => item.id)).toEqual([tid(1)]);
    expect(page.problem).toBeUndefined();
    const last = recorded(FollowListName.Followers, "p", null, { ids: [], bottom: "0" });
    expect(last).toMatchObject({ requestCursor: null, terminalCursor: true, problem: undefined });
  });

  const bookmarksPage = (instructions: unknown[]) =>
    readListPage(LedgerList.Bookmarks, "p", {
      archivedAt: "2026-03-01T12:00:00.000Z",
      method: "GET",
      url: "https://x.com/i/api/graphql/q/Bookmarks?variables=%7B%7D",
      status: 200,
      rateLimit: {},
      body: JSON.stringify({
        data: { bookmark_timeline_v2: { timeline: { instructions } } },
      }),
    });
  const readable = { entryId: `tweet-${tid(1)}`, sortIndex: "7", content: {} };
  const cursor = { entryId: "cursor-top-1", content: { cursorType: "Top", value: "t" } };

  it("still sights the save of an entry whose content it can't read", () => {
    const unreadable = { entryId: `tweet-${tid(2)}`, content: "invented" };
    const page = bookmarksPage([
      { type: "TimelineAddEntries", entries: [cursor, readable, unreadable] },
    ]);
    expect(page.problem).toBe(PageProblem.SkippedEntry);
    expect(page.items.map((item) => item.id)).toEqual([tid(1), tid(2)]);
  });

  it("still sights the saves beside an error of an unknown shape", () => {
    const page = recorded(LedgerList.Bookmarks, "p", null, {
      ids: [tid(1)],
      bottom: "c1",
      errors: [null],
    });
    expect(page.problem).toBe(PageProblem.GraphqlErrors);
    expect(page.items.map((item) => item.id)).toEqual([tid(1)]);
  });

  it("still sights the saves an HTTP error lists, as no coverage", () => {
    const page = recorded(LedgerList.Bookmarks, "p", null, {
      ids: [tid(1)],
      bottom: "c1",
      status: 503,
    });
    expect(page.problem).toBe(PageProblem.HttpStatus);
    expect(page.items.map((item) => item.id)).toEqual([tid(1)]);
  });

  it("is not coverage with errors that aren't a list", () => {
    const page = recorded(LedgerList.Bookmarks, "p", null, { ids: [tid(1)], bottom: "c1" });
    expect(page.problem).toBeUndefined();
    const body = JSON.parse(pageBody(LedgerList.Bookmarks, { ids: [tid(1)], bottom: "c1" }));
    const odd = readListPage(LedgerList.Bookmarks, "p", {
      archivedAt: "2026-03-01T12:00:00.000Z",
      method: "GET",
      url: "https://x.com/i/api/graphql/q/Bookmarks?variables=%7B%7D",
      status: 200,
      rateLimit: {},
      body: JSON.stringify({ ...body, errors: { message: "invented" } }),
    });
    expect(odd.problem).toBe(PageProblem.GraphqlErrors);
    expect(odd.items.map((item) => item.id)).toEqual([tid(1)]);
  });

  it("still sights the save an instruction replaces", () => {
    const replaced = { type: "TimelineReplaceEntry", entry: readable };
    const page = bookmarksPage([{ type: "TimelineAddEntries", entries: [cursor] }, replaced]);
    expect(page.problem).toBe(PageProblem.SkippedEntry);
    expect(page.items.map((item) => item.id)).toEqual([tid(1)]);
  });

  it.each<[string, unknown[], PageProblem]>([
    [
      "an instruction that replaces an entry",
      [
        { type: "TimelineAddEntries", entries: [cursor, readable] },
        { type: "TimelineReplaceEntry", entry: readable },
      ],
      PageProblem.SkippedEntry,
    ],
    [
      "an instruction that adds to a module",
      [
        { type: "TimelineAddEntries", entries: [cursor, readable] },
        { type: "TimelineAddToModule", moduleItems: [readable] },
      ],
      PageProblem.SkippedEntry,
    ],
    [
      "saves and no cursor, as a page cut off is",
      [{ type: "TimelineAddEntries", entries: [readable] }],
      PageProblem.SkippedEntry,
    ],
    [
      "two different cursors that continue it",
      [
        {
          type: "TimelineAddEntries",
          entries: [
            cursor,
            readable,
            ...["a", "b"].map((value) => ({
              entryId: `cursor-bottom-${value}`,
              content: { cursorType: "Bottom", value },
            })),
          ],
        },
      ],
      PageProblem.SkippedEntry,
    ],
    ["no entry at all, not even a cursor", [], PageProblem.NoTimeline],
    [
      "an empty list of entries",
      [{ type: "TimelineAddEntries", entries: [] }],
      PageProblem.NoTimeline,
    ],
  ])("is not coverage with %s", (_name, instructions, problem) => {
    expect(bookmarksPage(instructions).problem).toBe(problem);
  });
});
