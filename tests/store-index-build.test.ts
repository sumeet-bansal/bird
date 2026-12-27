import { Database } from "bun:sqlite";
import { afterAll, describe, expect, it } from "bun:test";
import { copyFileSync, existsSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { rebuildIndex, updateIndex } from "../src/lib/store/index-build.js";
import {
  ContextState,
  DetailState,
  INDEX_SCHEMA_VERSION,
  indexFileOf,
  MetaKey,
} from "../src/lib/store/index-schema.js";
import { LedgerError } from "../src/lib/store/ledger-read.js";
import { Route, TombstoneKind } from "../src/lib/store/records.js";
import {
  appendLedger,
  type Archived,
  archive,
  bookmarksPage,
  detailPage,
  dumpIndex,
  embedAnswer,
  embedTweet,
  followersPage,
  followingPage,
  likesPage,
  makeStore,
  removeStores,
  moduleEntry,
  nameOf,
  presentEntry,
  rowsOf,
  tombstoneResult,
  tweetEntry,
  tweetResult,
  wrapped,
} from "./store-fixtures.js";

afterAll(removeStores);

const options = { now: () => new Date("2027-01-01T00:00:00.000Z") };

const T1 = "2026-12-20T10:00:00.000Z";
const T2 = "2026-12-21T10:00:00.000Z";
const T3 = "2026-12-22T10:00:00.000Z";
const T4 = "2026-12-23T10:00:00.000Z";
const T5 = "2026-12-24T10:00:00.000Z";

function storeWith(records: readonly Archived[]): string {
  const store = makeStore();
  for (const record of records) {
    archive(store, record);
  }
  return store;
}

function tweetRow(store: string, id: string): Record<string, unknown> | undefined {
  return rowsOf(store, "SELECT * FROM tweets WHERE id = ?", id)[0];
}

function metrics(row: Record<string, unknown> | undefined): unknown {
  return JSON.parse(String(row?.["metrics"]));
}

const video = (bitrates: readonly number[]) => ({
  type: "video",
  media_url_https: "https://pbs.example/poster/1.jpg",
  url: "https://t.co/invented1",
  video_info: {
    duration_millis: 9000,
    variants: bitrates.map((bitrate) => ({
      content_type: "video/mp4",
      bitrate,
      url: `https://video.example/vid/avc1/${bitrate}x${bitrate}/clip.mp4`,
    })),
  },
});

describe("the index's merge rules", () => {
  it("uses an embed answer only for a tweet no logged-in response shows", () => {
    const store = storeWith([
      likesPage(T1, [
        tweetEntry("101", tweetResult({ id: "101", text: "as logged in", likes: 1 })),
      ]),
      embedAnswer(T3, "101", embedTweet({ id: "101", text: "as embedded", likes: 50 })),
      embedAnswer(T3, "102", embedTweet({ id: "102", text: "only embedded", likes: 7 }), {
        id: "00000001",
      }),
    ]);

    rebuildIndex(store, options);

    expect(tweetRow(store, "101")).toMatchObject({
      text: "as logged in",
      route: Route.LoggedIn,
      first_seen_at: T1,
      last_seen_at: T3,
      response: nameOf(likesPage(T1, [])),
    });
    expect(metrics(tweetRow(store, "101"))).toMatchObject({ likes: 1 });
    expect(tweetRow(store, "102")).toMatchObject({ text: "only embedded", route: Route.Embed });
    expect(rowsOf(store, "SELECT tweet_id, outcome FROM embed_answers ORDER BY tweet_id")).toEqual([
      { tweet_id: "101", outcome: "tweet" },
      { tweet_id: "102", outcome: "tweet" },
    ]);
  });

  it("takes each field from the newest logged-in response that carries it", () => {
    const article = (withBody: boolean) => ({
      article: {
        article_results: {
          result: {
            title: "An invented article",
            preview_text: "invented preview",
            ...(withBody ? { plain_text: "the invented article's whole body" } : {}),
          },
        },
      },
    });
    const detail = detailPage(T1, "101", [
      tweetEntry("101", tweetResult({ id: "101", likes: 1, extra: article(true) })),
    ]);
    const likes = likesPage(T2, [
      tweetEntry("101", tweetResult({ id: "101", likes: 7, extra: article(false) })),
    ]);
    const store = storeWith([detail, likes]);

    rebuildIndex(store, options);

    const row = tweetRow(store, "101");
    expect(JSON.parse(String(row?.["article"]))).toEqual({
      title: "An invented article",
      preview: "invented preview",
      body: "the invented article's whole body",
    });
    expect(metrics(row)).toMatchObject({ likes: 7 });
    expect(row?.["response"]).toBe(nameOf(likes));
    expect(JSON.parse(String(row?.["field_responses"]))).toEqual({ articleBody: nameOf(detail) });
  });

  it("keeps a long post's whole text when a newer response shows only its start", () => {
    const whole = "an invented long post ".repeat(20).trim();
    const longPost = tweetResult({
      id: "101",
      text: whole.slice(0, 40),
      extra: { note_tweet: { note_tweet_results: { result: { text: whole } } } },
    });
    const store = storeWith([
      detailPage(T1, "101", [tweetEntry("101", longPost)]),
      likesPage(T2, [tweetEntry("101", tweetResult({ id: "101", text: whole.slice(0, 40) }))]),
      embedAnswer(T3, "101", embedTweet({ id: "101", text: whole.slice(0, 40), longPost: true })),
    ]);

    rebuildIndex(store, options);

    expect(tweetRow(store, "101")).toMatchObject({ text: whole, is_note: 1, text_truncated: 0 });
  });

  it("marks a long post known only from an embed answer as cut short", () => {
    const store = storeWith([
      embedAnswer(T1, "101", embedTweet({ id: "101", text: "the first 280", longPost: true })),
    ]);

    rebuildIndex(store, options);

    expect(tweetRow(store, "101")).toMatchObject({
      text: "the first 280",
      is_note: 1,
      text_truncated: 1,
      route: Route.Embed,
    });
  });

  it("keeps the video renditions of every response", () => {
    const withVideo = (bitrates: readonly number[]) =>
      tweetResult({
        id: "101",
        legacy: { extended_entities: { media: [video(bitrates)] } },
      });
    const store = storeWith([
      likesPage(T1, [tweetEntry("101", withVideo([320, 720]))]),
      detailPage(T2, "101", [tweetEntry("101", withVideo([720, 1080]))]),
    ]);

    rebuildIndex(store, options);

    expect(
      rowsOf(store, "SELECT bitrate, width, response FROM video_renditions ORDER BY bitrate"),
    ).toEqual([
      { bitrate: 320, width: 320, response: nameOf(likesPage(T1, [])) },
      { bitrate: 720, width: 720, response: nameOf(detailPage(T2, "101", [])) },
      { bitrate: 1080, width: 1080, response: nameOf(detailPage(T2, "101", [])) },
    ]);
    // The row's own media is the newest response's.
    const media: unknown = JSON.parse(String(tweetRow(store, "101")?.["media"]));
    expect(media).toEqual([
      {
        kind: "video",
        imageUrl: "https://pbs.example/poster/1.jpg",
        videoUrl: "https://video.example/vid/avc1/1080x1080/clip.mp4",
        durationMs: 9000,
      },
    ]);
  });

  it("records that Twitter withholds a tweet apart from the tweet's content", () => {
    const store = storeWith([
      likesPage(T1, [tweetEntry("101", tweetResult({ id: "101", text: "seen while it was up" }))]),
      detailPage(T2, "101", [tweetEntry("101", tombstoneResult("This invented post was deleted"))]),
    ]);

    rebuildIndex(store, options);

    expect(tweetRow(store, "101")).toMatchObject({
      text: "seen while it was up",
      last_seen_at: T1,
    });
    expect(rowsOf(store, "SELECT * FROM tombstones")).toEqual([
      {
        tweet_id: "101",
        kind: TombstoneKind.Tombstone,
        reason: "This invented post was deleted",
        observed_at: T2,
        route: Route.LoggedIn,
        response: nameOf(detailPage(T2, "101", [])),
      },
    ]);
    // The conversation that came back with the tombstone is still the tweet's own.
    expect(rowsOf(store, "SELECT tweet_id, observed_at FROM details")).toEqual([
      { tweet_id: "101", observed_at: T2 },
    ]);
  });

  it("breaks equal fetch times by file name", () => {
    const page = (id: string, likes: number) =>
      likesPage(T1, [tweetEntry("101", tweetResult({ id: "101", likes }))], id);
    const store = storeWith([page("bbbbbbbb", 2), page("aaaaaaaa", 1)]);

    rebuildIndex(store, options);

    expect(metrics(tweetRow(store, "101"))).toMatchObject({ likes: 2 });
    expect(tweetRow(store, "101")?.["response"]).toBe(nameOf(page("bbbbbbbb", 2)));
  });

  it("reads the tweet inside the wrapper of a tweet with limited actions", () => {
    const store = storeWith([
      detailPage(T1, "101", [
        tweetEntry("101", wrapped(tweetResult({ id: "101", text: "wrapped focal" }))),
        moduleEntry("1", [
          {
            id: "102",
            result: wrapped(tweetResult({ id: "102", text: "wrapped reply", replyTo: "101" })),
          },
        ]),
      ]),
    ]);

    rebuildIndex(store, options);

    expect(rowsOf(store, "SELECT id, text, in_reply_to_id FROM tweets ORDER BY id")).toEqual([
      { id: "101", text: "wrapped focal", in_reply_to_id: null },
      { id: "102", text: "wrapped reply", in_reply_to_id: "101" },
    ]);
    expect(rowsOf(store, "SELECT tweet_id FROM details")).toEqual([{ tweet_id: "101" }]);
  });
});

/** A store's worth of responses that exercise every table. */
function everyKind(): Archived[] {
  const quoted = tweetResult({ id: "102", author: { id: "9002" }, text: "quoted original" });
  return [
    likesPage(T1, [
      tweetEntry("101", tweetResult({ id: "101", likes: 1, quoted }), "30"),
      tweetEntry("103", tweetResult({ id: "103", author: { id: "9003" }, replyTo: "104" }), "20"),
      tweetEntry(
        "105",
        tweetResult({
          id: "105",
          quotedId: "106",
          legacy: { extended_entities: { media: [video([320, 720])] } },
        }),
        "10",
      ),
    ]),
    bookmarksPage(T2, [
      tweetEntry("101", tweetResult({ id: "101", likes: 4, quoted })),
      tweetEntry(
        "107",
        tweetResult({
          id: "107",
          reposted: tweetResult({ id: "108", author: { id: "9002", handle: "renamed" } }),
        }),
      ),
    ]),
    detailPage(T3, "101", [
      tweetEntry("101", wrapped(tweetResult({ id: "101", likes: 9, quoted }))),
      moduleEntry("1", [
        { id: "109", result: tweetResult({ id: "109", replyTo: "101", author: { id: "9003" } }) },
        { id: "110", result: tombstoneResult("This invented post is unavailable") },
      ]),
    ]),
    detailPage(T2, "103", [
      tweetEntry("104", tombstoneResult("This invented post was deleted")),
      tweetEntry(
        "103",
        tweetResult({ id: "103", author: { id: "9003" }, replyTo: "104", likes: 6 }),
      ),
    ]),
    detailPage(T4, "101", [tweetEntry("101", tweetResult({ id: "101", likes: 12, quoted }))], {
      id: "00000001",
    }),
    embedAnswer(T2, "106", embedTweet({ id: "106", author: { id: "9004" }, longPost: true })),
    embedAnswer(
      T4,
      "111",
      embedTweet({
        id: "111",
        author: { id: "9003", handle: "embedname" },
        parent: embedTweet({ id: "106", author: { id: "9004" }, likes: 77 }),
        quoted: embedTweet({ id: "101", text: "embed copy of a logged-in tweet" }),
      }),
      { id: "00000001" },
    ),
    embedAnswer(T3, "112", "", { status: 404 }),
    embedAnswer(
      T3,
      "113",
      { __typename: "TweetTombstone", tombstone: { text: { text: "Invented embed reason" } } },
      { id: "00000002" },
    ),
    followingPage(T1, [
      { id: "9002", following: true },
      { id: "9005", following: true, followedBy: true },
    ]),
    followingPage(T1, [{ id: "9006", following: true }], "00000001"),
    followersPage(T1, [{ id: "9005" }, { id: "9007" }]),
    followingPage(T5, [{ id: "9002", following: true, bio: "" }], "00000002"),
  ];
}

function writeEveryLedger(store: string): void {
  const names = everyKind().map(nameOf);
  appendLedger(store, "likes.jsonl", [
    presentEntry("101", "30"),
    presentEntry("103", "20"),
    {
      tweetId: "105",
      status: "removed",
      firstSeen: T1,
      lastSeen: T1,
      sortIndex: "10",
      events: [
        { type: "added", at: T1, response: names[0] },
        { type: "removed", at: T3, walk: "invented-walk", why: "absent from a complete walk" },
      ],
    },
    presentEntry("199", "5"),
  ]);
  appendLedger(store, "bookmarks.jsonl", [presentEntry("107"), presentEntry("101")]);
  appendLedger(store, "follows.walks.jsonl", [
    {
      id: "follows-old",
      kind: "full",
      pages: [names[12]],
      ended: "both lists read to the end",
      startedAt: T1,
      closedAt: T1,
    },
    {
      id: "follows-new",
      kind: "full",
      pages: [names[9], names[10], names[11]],
      ended: "both lists read to the end",
      startedAt: T1,
      closedAt: T1,
    },
  ]);
}

/** A repeatable shuffle. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  let state = seed;
  const next = (): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return state / 2_147_483_648;
  };
  return items
    .map((item) => ({ item, key: next() }))
    .toSorted((a, b) => a.key - b.key)
    .map(({ item }) => item);
}

describe("order independence", () => {
  const rebuilt = (() => {
    const store = storeWith(everyKind());
    writeEveryLedger(store);
    rebuildIndex(store, options);
    return dumpIndex(store);
  })();

  it("fills every table from the sample store", () => {
    for (const [table, rows] of Object.entries(rebuilt)) {
      expect(rows.length, table).toBeGreaterThan(0);
    }
  });

  it.each([1, 2, 3, 4, 5, 6])(
    "gives a rebuild's rows when responses arrive one at a time in shuffled order %d",
    (seed) => {
      const store = makeStore();
      for (const record of shuffled(everyKind(), seed)) {
        archive(store, record);
        const result = updateIndex(store, options);
        expect(result.responsesRead).toBe(1);
      }
      writeEveryLedger(store);
      updateIndex(store, options);

      expect(dumpIndex(store)).toEqual(rebuilt);
    },
  );

  it.each([1, 4, 9, 12])("gives a rebuild's rows in two increments split at %d", (split) => {
    const records = everyKind();
    const store = storeWith(records.slice(0, split));
    updateIndex(store, options);
    for (const record of records.slice(split)) {
      archive(store, record);
    }
    writeEveryLedger(store);
    const second = updateIndex(store, options);

    expect(second).toMatchObject({ rebuilt: false, responsesRead: records.length - split });
    expect(dumpIndex(store)).toEqual(rebuilt);
  });

  it("gives a rebuild's rows when the later responses are indexed first", () => {
    const records = everyKind();
    const store = storeWith(records.slice(6));
    updateIndex(store, options);
    for (const record of records.slice(0, 6)) {
      archive(store, record);
    }
    writeEveryLedger(store);
    updateIndex(store, options);

    expect(dumpIndex(store)).toEqual(rebuilt);
  });
});

describe("a build that lost the store's lock", () => {
  it.each([
    ["an update", updateIndex],
    ["a rebuild", rebuildIndex],
  ])("%s leaves the index and the new holder's staging file alone", (_name, run) => {
    const [first, ...rest] = everyKind();
    const store = storeWith(first ? [first] : []);
    rebuildIndex(store, options);
    const before = dumpIndex(store);
    for (const record of rest) {
      archive(store, record);
    }
    const staging = path.join(store, "index.sqlite.building");
    const holdsStore = (): boolean => {
      writeFileSync(staging, "the new holder's");
      return false;
    };
    expect(() => run(store, { ...options, holdsStore })).toThrow("took the store's lock");
    expect(dumpIndex(store)).toEqual(before);
    expect(readFileSync(staging, "utf8")).toBe("the new holder's");
  });
});

describe("the derived tables", () => {
  const store = storeWith(everyKind());
  writeEveryLedger(store);
  const result = rebuildIndex(store, options);

  it("reports what it built", () => {
    expect(result).toEqual({
      changed: true,
      rebuilt: true,
      responsesRead: 13,
      problems: 0,
      problemResponses: [],
      bareUsers: 0,
      tweets: 9,
      users: 7,
      saves: 6,
      tombstones: 4,
    });
  });

  it("lists saves in the ledger's order with their removal", () => {
    expect(
      rowsOf(store, "SELECT * FROM collection_items WHERE collection = 'likes' ORDER BY position"),
    ).toEqual([
      {
        collection: "likes",
        tweet_id: "101",
        position: 0,
        status: "present",
        first_seen_at: T1,
        removed_observed_at: null,
        removed_why: null,
        sort_index: "30",
      },
      {
        collection: "likes",
        tweet_id: "103",
        position: 1,
        status: "present",
        first_seen_at: T1,
        removed_observed_at: null,
        removed_why: null,
        sort_index: "20",
      },
      {
        collection: "likes",
        tweet_id: "105",
        position: 2,
        status: "removed",
        first_seen_at: T1,
        removed_observed_at: T3,
        removed_why: "absent from a complete walk",
        sort_index: "10",
      },
      {
        collection: "likes",
        tweet_id: "199",
        position: 3,
        status: "present",
        first_seen_at: T1,
        removed_observed_at: null,
        removed_why: null,
        sort_index: "5",
      },
    ]);
  });

  it("says how complete each save's context is", () => {
    expect(
      rowsOf(
        store,
        "SELECT tweet_id, ancestors, quotes, detail FROM context WHERE collection = 'likes' ORDER BY tweet_id",
      ),
    ).toEqual([
      {
        tweet_id: "101",
        ancestors: ContextState.NotApplicable,
        quotes: ContextState.Complete,
        detail: DetailState.Observed,
      },
      {
        // Its parent is withheld, and its conversation was fetched.
        tweet_id: "103",
        ancestors: ContextState.Unavailable,
        quotes: ContextState.NotApplicable,
        detail: DetailState.Observed,
      },
      {
        // The tweet it quotes is known from an embed answer.
        tweet_id: "105",
        ancestors: ContextState.NotApplicable,
        quotes: ContextState.Complete,
        detail: DetailState.Pending,
      },
      {
        // Saved, but in no response.
        tweet_id: "199",
        ancestors: ContextState.Missing,
        quotes: ContextState.Missing,
        detail: DetailState.Pending,
      },
    ]);
  });

  it("takes the follow lists from the newest complete read", () => {
    expect(rowsOf(store, "SELECT * FROM follows ORDER BY user_id")).toEqual([
      { user_id: "9002", following: 1, follower: 0 },
      { user_id: "9005", following: 1, follower: 1 },
      { user_id: "9006", following: 1, follower: 0 },
      { user_id: "9007", following: 0, follower: 1 },
    ]);
    expect(rowsOf(store, "SELECT value FROM meta WHERE key = ?", MetaKey.FollowsAt)).toEqual([
      { value: T1 },
    ]);
  });

  it("keeps a user's fields per response: an emptied bio replaces the old one", () => {
    expect(
      rowsOf(
        store,
        "SELECT screen_name, description, following, followed_by FROM users WHERE id = '9002'",
      ),
    ).toEqual([{ screen_name: "user9002", description: "", following: 1, followed_by: null }]);
  });

  it("finds tweets by their text, their author and the tweet they quote", () => {
    const search = (query: string): unknown[] =>
      rowsOf(
        store,
        "SELECT tweet_id FROM tweets_fts WHERE tweets_fts MATCH ? ORDER BY tweet_id",
        query,
      ).map((row) => row["tweet_id"]);

    expect(search('text:"invented text 109"')).toEqual(["109"]);
    expect(search("author:user9004")).toEqual(["106"]);
    expect(search('quoted:"quoted original"')).toEqual(["101"]);
  });

  it("records its schema version and build time", () => {
    expect(
      rowsOf(
        store,
        "SELECT key, value FROM meta WHERE key IN (?, ?) ORDER BY key",
        MetaKey.BuiltAt,
        MetaKey.SchemaVersion,
      ),
    ).toEqual([
      { key: MetaKey.BuiltAt, value: "2027-01-01T00:00:00.000Z" },
      { key: MetaKey.SchemaVersion, value: String(INDEX_SCHEMA_VERSION) },
    ]);
  });
});

describe("updating the index", () => {
  const first = [
    likesPage(T1, [
      tweetEntry(
        "101",
        tweetResult({ id: "101", quoted: tweetResult({ id: "102", author: { id: "9002" } }) }),
      ),
    ]),
  ];

  it("reads only the responses it has not read", () => {
    const store = storeWith(first);
    expect(updateIndex(store, options)).toMatchObject({ rebuilt: true, responsesRead: 1 });

    archive(
      store,
      detailPage(T2, "101", [tweetEntry("101", tweetResult({ id: "101", likes: 5 }))]),
    );
    archive(store, {
      at: T2,
      url: "https://x.com/i/api/graphql/invented-query-id/SearchTimeline?variables=%7B%7D",
      body: { data: {} },
    });

    expect(updateIndex(store, options)).toMatchObject({
      changed: true,
      rebuilt: false,
      responsesRead: 1,
      tweets: 2,
    });
  });

  it("leaves the file alone when nothing is new", () => {
    const store = storeWith(first);
    updateIndex(store, options);
    const before = statSync(indexFileOf(store));

    const result = updateIndex(store, { now: () => new Date("2028-01-01T00:00:00.000Z") });

    expect(result).toMatchObject({ changed: false, responsesRead: 0, tweets: 2 });
    const after = statSync(indexFileOf(store));
    expect({ ino: after.ino, mtimeMs: after.mtimeMs }).toEqual({
      ino: before.ino,
      mtimeMs: before.mtimeMs,
    });
    expect(existsSync(`${indexFileOf(store)}.building`)).toBe(false);
  });

  it("rebuilds the saves when only the ledger changed", () => {
    const store = storeWith(first);
    updateIndex(store, options);

    appendLedger(store, "likes.jsonl", [presentEntry("101")]);
    const result = updateIndex(store, options);

    expect(result).toMatchObject({ changed: true, rebuilt: false, responsesRead: 0, saves: 1 });
  });

  it("rewrites the search rows a new response reaches: a renamed author, an edited quoted tweet", () => {
    const store = storeWith(first);
    updateIndex(store, options);

    archive(
      store,
      likesPage(T2, [
        tweetEntry(
          "102",
          tweetResult({
            id: "102",
            text: "edited original",
            author: { id: "9002", handle: "newhandle" },
          }),
        ),
      ]),
    );
    updateIndex(store, options);

    expect(
      rowsOf(store, "SELECT tweet_id, author, quoted FROM tweets_fts ORDER BY tweet_id"),
    ).toEqual([
      { tweet_id: "101", author: "user9000 User 9000", quoted: "edited original" },
      { tweet_id: "102", author: "newhandle User 9002", quoted: "" },
    ]);
  });

  it("does not read a problem response twice, and counts it", () => {
    const store = storeWith(first);
    archive(store, { ...likesPage(T2, []), body: { data: { user: "not an object" } } });
    archive(store, { ...likesPage(T3, []), body: "<html>not json</html>" });

    const shape = archive(store, {
      ...likesPage(T2, []),
      body: { data: { user: 7 } },
      id: "00000001",
    });
    const dir = path.join(store, "archive", "2026/12/22");
    writeFileSync(path.join(dir, "damaged-Likes-00000002.json.gz"), "not gzip");

    expect(updateIndex(store, options)).toMatchObject({
      responsesRead: 5,
      problems: 4,
      problemResponses: [
        { name: nameOf(likesPage(T2, [])), problem: "shape" },
        { name: shape, problem: "shape" },
        { name: nameOf(likesPage(T3, [])), problem: "not-json" },
        { name: "2026/12/22/damaged-Likes-00000002", problem: "unreadable" },
      ],
      tweets: 2,
    });
    expect(
      rowsOf(store, "SELECT problem FROM responses WHERE problem IS NOT NULL ORDER BY problem"),
    ).toEqual([
      { problem: "not-json" },
      { problem: "shape" },
      { problem: "shape" },
      { problem: "unreadable" },
    ]);
    expect(updateIndex(store, options)).toMatchObject({ changed: false, responsesRead: 0 });
  });
});

describe("records that carry too little", () => {
  it("indexes no row for a user shown by id alone, and keeps the user in the follow lists", () => {
    const following = followingPage(T1, [{ id: "9001" }, { id: "9002", bare: true }]);
    const followers = followersPage(T1, [{ id: "9003", bare: true }, { id: "9001" }]);
    const store = storeWith([following, followers]);
    appendLedger(store, "follows.walks.jsonl", [
      {
        id: "follows-1",
        kind: "full",
        pages: [nameOf(following), nameOf(followers)],
        ended: "both lists read to the end",
        startedAt: T1,
        closedAt: T1,
      },
    ]);

    const result = rebuildIndex(store, options);

    expect(result).toMatchObject({ problems: 0, bareUsers: 2, users: 1 });
    expect(rowsOf(store, "SELECT id FROM users")).toEqual([{ id: "9001" }]);
    expect(rowsOf(store, "SELECT * FROM follows ORDER BY user_id")).toEqual([
      { user_id: "9001", following: 1, follower: 1 },
      { user_id: "9002", following: 1, follower: 0 },
      { user_id: "9003", following: 0, follower: 1 },
    ]);
  });

  it("leaves a user's row as it was when a later response shows the id alone", () => {
    const store = storeWith([
      followingPage(T1, [{ id: "9001", handle: "invented" }]),
      followingPage(T2, [{ id: "9001", bare: true }]),
    ]);

    expect(updateIndex(store, options)).toMatchObject({ bareUsers: 1, users: 1 });
    expect(rowsOf(store, "SELECT screen_name, last_seen_at FROM users")).toEqual([
      { screen_name: "invented", last_seen_at: T1 },
    ]);
  });

  it("indexes nothing under an id too large for a tweet or user", () => {
    const tooLarge = "99999999999999999999";
    const store = storeWith([
      likesPage(T1, [
        tweetEntry(tooLarge, tweetResult({ id: tooLarge })),
        tweetEntry("101", tweetResult({ id: "101", quotedId: tooLarge, author: { id: tooLarge } })),
      ]),
    ]);

    expect(rebuildIndex(store, options)).toMatchObject({ problems: 0, tweets: 1, users: 0 });
    expect(rowsOf(store, "SELECT id, author_id, quoted_id FROM tweets")).toEqual([
      { id: "101", author_id: null, quoted_id: null },
    ]);
  });
});

describe("replacing the index", () => {
  const first = [likesPage(T1, [tweetEntry("101", tweetResult({ id: "101" }))])];
  const second = likesPage(T2, [tweetEntry("102", tweetResult({ id: "102" }))]);

  it("leaves the old index whole when a build fails", () => {
    const store = storeWith(first);
    rebuildIndex(store, options);
    const before = readFileSync(indexFileOf(store));

    archive(store, second);
    appendLedger(store, "likes.jsonl", [{ tweetId: "not digits" }]);

    expect(() => updateIndex(store, options)).toThrow(LedgerError);
    expect(() => rebuildIndex(store, options)).toThrow(LedgerError);
    expect(readFileSync(indexFileOf(store)).equals(before)).toBe(true);
    expect(existsSync(`${indexFileOf(store)}.building`)).toBe(false);
  });

  it("discards what a build that died left behind", () => {
    const store = storeWith(first);
    writeFileSync(`${indexFileOf(store)}.building`, "half a build");

    expect(updateIndex(store, options)).toMatchObject({ rebuilt: true, tweets: 1 });
    expect(existsSync(`${indexFileOf(store)}.building`)).toBe(false);
  });

  it("puts a new file in the index's place, so a reader's own clone of the old one still answers", () => {
    const store = storeWith(first);
    rebuildIndex(store, options);
    const clone = path.join(store, "reader-clone.sqlite");
    copyFileSync(indexFileOf(store), clone);
    const reader = new Database(clone, { readonly: true });
    const count = (db: Database): unknown => db.prepare("SELECT count(*) AS n FROM tweets").get();
    const before = statSync(indexFileOf(store)).ino;

    archive(store, second);
    updateIndex(store, options);

    expect(statSync(indexFileOf(store)).ino).not.toBe(before);
    expect(count(reader)).toEqual({ n: 1 });
    reader.close();
    const reopened = new Database(indexFileOf(store), { readonly: true });
    expect(count(reopened)).toEqual({ n: 2 });
    reopened.close();
  });

  it("rebuilds an index of another schema version", () => {
    const store = storeWith(first);
    rebuildIndex(store, options);
    const db = new Database(indexFileOf(store));
    db.prepare("UPDATE meta SET value = '0' WHERE key = ?").run(MetaKey.SchemaVersion);
    db.close();

    expect(updateIndex(store, options)).toMatchObject({ changed: true, rebuilt: true });
    expect(rowsOf(store, "SELECT value FROM meta WHERE key = ?", MetaKey.SchemaVersion)).toEqual([
      { value: String(INDEX_SCHEMA_VERSION) },
    ]);
  });

  it("rebuilds over a file that is not an index", () => {
    const store = storeWith(first);
    writeFileSync(indexFileOf(store), "not a database");

    expect(updateIndex(store, options)).toMatchObject({ rebuilt: true, tweets: 1 });
  });

  it("rebuilds when the archive no longer holds a response the index read", () => {
    const store = storeWith(first);
    const name = archive(store, second);
    updateIndex(store, options);

    rmSync(path.join(store, "archive", `${name}.json.gz`));

    expect(updateIndex(store, options)).toMatchObject({ rebuilt: true, tweets: 1 });
  });

  it("keeps the follow lists of the read before when a page of the newest can't be read", () => {
    const [older, newer, followers] = [
      followingPage(T1, [{ id: "9002" }, { id: "9005" }]),
      followingPage(T2, [{ id: "9006" }], "00000001"),
      followersPage(T1, [{ id: "9007" }]),
    ];
    const store = storeWith([older, newer, followers]);
    const read = (id: string, page: Archived) => ({
      id,
      kind: "full",
      pages: [nameOf(page), nameOf(followers)],
      ended: "both lists read to the end",
      startedAt: T1,
      closedAt: T1,
    });
    appendLedger(store, "follows.walks.jsonl", [
      read("follows-1", older),
      read("follows-2", newer),
    ]);
    writeFileSync(path.join(store, "archive", `${nameOf(newer)}.json.gz`), "half a file");

    expect(rebuildIndex(store, options).problemResponses).toHaveLength(1);
    expect(rowsOf(store, "SELECT user_id FROM follows ORDER BY user_id")).toEqual([
      { user_id: "9002" },
      { user_id: "9005" },
      { user_id: "9007" },
    ]);
  });

  it("refuses follow lists whose pages the archive lacks", () => {
    const store = storeWith(first);
    appendLedger(store, "follows.walks.jsonl", [
      {
        id: "follows-1",
        kind: "full",
        pages: ["2026/12/20/invented-Following-00000000"],
        ended: "both lists read to the end",
        startedAt: T1,
        closedAt: T1,
      },
    ]);

    expect(() => rebuildIndex(store, options)).toThrow("names a page the archive does not hold");
    expect(existsSync(indexFileOf(store))).toBe(false);
  });
});
