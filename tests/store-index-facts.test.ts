import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { Database } from "bun:sqlite";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateIndex } from "../src/lib/store/index-build.js";
import { IndexFacts, TweetContent, type TweetFacts } from "../src/lib/store/index-facts.js";
import { indexFileOf } from "../src/lib/store/index-schema.js";
import { withIndexCopy } from "../src/lib/sync/index-port.js";
import {
  archive,
  type Archived,
  detailPage,
  embedAnswer,
  embedTweet,
  likesPage,
  moduleEntry,
  moduleItems,
  tombstoneResult,
  tweetEntry,
  tweetResult,
} from "./store-fixtures.js";

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-21T10:00:00.000Z";
const T3 = "2026-12-22T10:00:00.000Z";
const T4 = "2026-12-22T11:00:00.000Z";
/** The invented tweets state `T2` as their time, so this is in their first day and `T3` past it. */
const FIRST_DAY = "2026-12-21T20:00:00.000Z";
const AUTHOR = { id: "9001" };
const OTHER = { id: "9002" };

const stores: string[] = [];
afterEach(() => {
  for (const store of stores.splice(0)) {
    rmSync(store, { recursive: true, force: true });
  }
});

function storeWith(records: readonly Archived[]): string {
  const store = mkdtempSync(path.join(tmpdir(), "bird-store-"));
  stores.push(store);
  for (const record of records) {
    archive(store, record);
  }
  updateIndex(store);
  return store;
}

function factsOf(records: readonly Archived[], tweetId: string): TweetFacts | undefined {
  const index = new IndexFacts(storeWith(records), new Map());
  try {
    return index.facts(tweetId);
  } finally {
    index.close();
  }
}

const tweet = (id: string, author = AUTHOR, replyTo?: string) => ({
  id,
  result: tweetResult({ id, author, ...(replyTo ? { replyTo } : {}) }),
});
const focal = tweetEntry("101", tweetResult({ id: "101", author: AUTHOR }));

describe("what the index holds of a tweet", () => {
  it("says nothing of a tweet no response names", () => {
    expect(factsOf([likesPage(T1, [focal])], "999")).toBeUndefined();
  });

  it("tells a tweet a list showed from one whose conversation was read", () => {
    expect(factsOf([likesPage(T1, [focal])], "101")).toMatchObject({
      content: TweetContent.LoggedIn,
      conversationAt: null,
      embedAnswered: false,
      unavailable: false,
    });
    expect(factsOf([detailPage(T1, "101", [focal])], "101")).toMatchObject({
      conversationAt: T1,
    });
  });

  it("tells a long post only an embed answer shows, and names what it replies to and quotes", () => {
    const answer = embedTweet({
      id: "101",
      author: AUTHOR,
      longPost: true,
      quoted: embedTweet({ id: "102" }),
    });
    expect(factsOf([embedAnswer(T1, "101", answer)], "101")).toEqual({
      content: TweetContent.Embed,
      truncated: true,
      unavailable: false,
      publishedAt: Date.parse(T2),
      conversationAt: null,
      embedAnswered: true,
      inReplyTo: null,
      quotes: "102",
      threadCursor: null,
    });
  });

  it("holds a withheld tweet as unavailable until a later response shows it", () => {
    const withheld = detailPage(T2, "101", [tweetEntry("101", tombstoneResult("invented"))]);
    expect(factsOf([withheld], "101")).toMatchObject({
      content: TweetContent.None,
      unavailable: true,
      conversationAt: T2,
    });
    expect(factsOf([likesPage(T1, [focal]), withheld], "101")?.unavailable).toBe(true);
    expect(factsOf([withheld, likesPage(T3, [focal])], "101")?.unavailable).toBe(false);
  });
});

describe("where an author's thread goes on", () => {
  const first = (items: ReturnType<typeof tweet>[], showMore?: string) =>
    detailPage(T1, "101", [focal, moduleEntry("102", items, showMore)]);
  const later = (
    at: string,
    cursor: string,
    items: ReturnType<typeof tweet>[],
    options: { showMore?: string; errors?: unknown[] } = {},
  ) =>
    detailPage(at, "101", [], {
      cursor,
      instructions: [
        { type: "TimelineAddToModule", moduleItems: moduleItems("102", items, options.showMore) },
      ],
      ...(options.errors ? { errors: options.errors } : {}),
    });
  const own = [tweet("102", AUTHOR, "101"), tweet("103", AUTHOR, "102")];

  it.each<[string, Archived[], string | null]>([
    ["a thread listed to its end", [first(own)], null],
    ["a thread cut short", [first(own, "more-1")], "more-1"],
    [
      "a module where someone else replied",
      [first([tweet("102", AUTHOR, "101"), tweet("103", OTHER, "102")], "more-1")],
      null,
    ],
    ["another person's replies", [first([tweet("102", OTHER, "101")], "more-1")], null],
    [
      "a later page that reaches the end",
      [first(own, "more-1"), later(T2, "more-1", [tweet("104", AUTHOR, "103")])],
      null,
    ],
    [
      "a later page cut short in turn",
      [
        first(own, "more-1"),
        later(T2, "more-1", [tweet("104", AUTHOR, "103")], { showMore: "more-2" }),
      ],
      "more-2",
    ],
    [
      "a thread stopped partway whose first page was read again since",
      [
        first(own, "more-1"),
        later(T2, "more-1", [tweet("104", AUTHOR, "103")], { showMore: "more-2" }),
        detailPage(FIRST_DAY, "101", [focal, moduleEntry("102", own, "more-1")]),
      ],
      "more-2",
    ],
    [
      "a thread read to its end in its first day and read again since, under the same cursor",
      [
        first(own, "more-1"),
        later(T2, "more-1", [tweet("104", AUTHOR, "103")]),
        detailPage(T3, "101", [focal, moduleEntry("102", own, "more-1")]),
      ],
      "more-1",
    ],
    [
      "the same, read again beside an error",
      [
        first(own, "more-1"),
        later(T2, "more-1", [tweet("104", AUTHOR, "103")]),
        detailPage(T3, "101", [focal, moduleEntry("102", own, "more-1")], {
          errors: [{ message: "invented" }],
        }),
      ],
      "more-1",
    ],
    [
      "the same, that cursor answered again",
      [
        first(own, "more-1"),
        later(T2, "more-1", [tweet("104", AUTHOR, "103")]),
        detailPage(T3, "101", [focal, moduleEntry("102", own, "more-1")]),
        later(T4, "more-1", [tweet("104", AUTHOR, "103"), tweet("105", AUTHOR, "104")]),
      ],
      null,
    ],
    ["a later page that held nothing", [first(own, "more-1"), later(T2, "more-1", [])], null],
    [
      "a later page that failed",
      [first(own, "more-1"), later(T2, "more-1", [], { errors: [{ message: "invented" }] })],
      "more-1",
    ],
    [
      "a thread whose next tweet another response showed",
      [
        first(own, "more-1"),
        likesPage(T2, [tweetEntry("104", tweet("104", AUTHOR, "103").result)]),
      ],
      null,
    ],
  ])("%s", (_name, records, cursor) => {
    expect(factsOf(records, "101")?.threadCursor).toBe(cursor);
  });
});

describe("opening the index", () => {
  it("names the command to run when there is no index, or one of another version", () => {
    const store = storeWith([]);
    const db = new Database(indexFileOf(store));
    db.run("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
    db.close();
    expect(() => new IndexFacts(store, new Map())).toThrow("bird sync --rebuild");

    rmSync(indexFileOf(store));
    expect(() => new IndexFacts(store, new Map())).toThrow("bird sync --rebuild");
    expect(() => withIndexCopy(store, (facts) => facts("101"))).toThrow("bird sync --rebuild");
    expect(existsSync(indexFileOf(store))).toBe(false);
  });

  it("answers from a private copy after the index is replaced", () => {
    const store = storeWith([likesPage(T1, [focal])]);
    withIndexCopy(store, (facts) => {
      expect(facts("101")).toBeDefined();
      archive(store, likesPage(T2, [tweetEntry("105", tweetResult({ id: "105" }))]));
      updateIndex(store);
      expect(facts("101")).toBeDefined();
      expect(facts("105")).toBeUndefined();
    });
  });
});
