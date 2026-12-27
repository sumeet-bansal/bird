import { Database } from "bun:sqlite";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gzipSync } from "node:zlib";

/** Invented archive records and ledger lines for the store's tests, and a dump of the index. */

const stores: string[] = [];

/** A new, empty store folder. A test file that makes one removes them all with `removeStores`. */
export function makeStore(): string {
  const store = mkdtempSync(path.join(tmpdir(), "bird-store-"));
  stores.push(store);
  return store;
}

/** Deletes every store this file made; for a test file's `afterAll`. */
export function removeStores(): void {
  for (const store of stores.splice(0)) {
    rmSync(store, { recursive: true, force: true });
  }
}

const GRAPHQL = "https://x.com/i/api/graphql/invented-query-id";

export interface Archived {
  /** ISO 8601 with milliseconds. */
  at: string;
  url: string;
  status?: number;
  body: unknown;
  /** The 8 hex digits that end the file's name. */
  id?: string;
}

function operationOf(url: string): string {
  const last = new URL(url).pathname.split("/").at(-1) ?? "response";
  return last.replace(/[^a-zA-Z0-9]+/g, "-");
}

/** The name `response-archive.ts` gives a response: `YYYY/MM/DD/<time>-<operation>-<id>`. */
export function nameOf(record: Archived): string {
  const day = record.at.slice(0, 10).replaceAll("-", "/");
  const stamp = record.at.replaceAll(/[:.]/g, "-");
  return `${day}/${stamp}-${operationOf(record.url)}-${record.id ?? "00000000"}`;
}

/** Writes one response into the store's archive as bird does and returns its name. */
export function archive(storeDir: string, record: Archived): string {
  const name = nameOf(record);
  const file = path.join(storeDir, "archive", `${name}.json.gz`);
  mkdirSync(path.dirname(file), { recursive: true });
  const body = typeof record.body === "string" ? record.body : JSON.stringify(record.body);
  writeFileSync(
    file,
    gzipSync(
      JSON.stringify({
        archivedAt: record.at,
        method: "GET",
        url: record.url,
        status: record.status ?? 200,
        rateLimit: {},
        body,
      }),
    ),
  );
  return name;
}

export function appendLedger(storeDir: string, file: string, records: readonly unknown[]): void {
  mkdirSync(path.join(storeDir, "collections"), { recursive: true });
  appendFileSync(
    path.join(storeDir, "collections", file),
    records.map((record) => `${JSON.stringify(record)}\n`).join(""),
  );
}

export interface UserSpec {
  id: string;
  handle?: string;
  name?: string;
  bio?: string;
  following?: boolean;
  followedBy?: boolean;
  /** Shown by id alone, with no name, handle or other field. */
  bare?: boolean;
}

export function userResult(user: UserSpec): Record<string, unknown> {
  if (user.bare) {
    return { __typename: "User", rest_id: user.id, legacy: {} };
  }
  return {
    __typename: "User",
    rest_id: user.id,
    is_blue_verified: false,
    core: { screen_name: user.handle ?? `user${user.id}`, name: user.name ?? `User ${user.id}` },
    avatar: { image_url: `https://pbs.example/avatar/${user.id}.jpg` },
    legacy: { description: user.bio ?? `invented bio ${user.id}`, followers_count: 10 },
    ...(user.following === undefined && user.followedBy === undefined
      ? {}
      : {
          relationship_perspectives: {
            ...(user.following === undefined ? {} : { following: user.following }),
            ...(user.followedBy === undefined ? {} : { followed_by: user.followedBy }),
          },
        }),
  };
}

export interface TweetSpec {
  id: string;
  author?: UserSpec;
  text?: string;
  likes?: number;
  replyTo?: string;
  /** The quoted tweet nested as Twitter sends it, or just its id when Twitter leaves the tweet out. */
  quoted?: Record<string, unknown>;
  quotedId?: string;
  reposted?: Record<string, unknown>;
  /** Merged over `legacy`. */
  legacy?: Record<string, unknown>;
  /** Merged over the result. */
  extra?: Record<string, unknown>;
}

export function tweetResult(tweet: TweetSpec): Record<string, unknown> {
  const author = tweet.author ?? { id: "9000" };
  const quotedId =
    tweet.quotedId ??
    (typeof tweet.quoted?.["rest_id"] === "string" ? tweet.quoted["rest_id"] : undefined);
  return {
    __typename: "Tweet",
    rest_id: tweet.id,
    core: { user_results: { result: userResult(author) } },
    views: { count: "100" },
    legacy: {
      full_text: tweet.text ?? `invented text ${tweet.id}`,
      lang: "en",
      created_at: "Mon Dec 21 10:00:00 +0000 2026",
      user_id_str: author.id,
      conversation_id_str: tweet.replyTo ?? tweet.id,
      favorite_count: tweet.likes ?? 1,
      retweet_count: 2,
      reply_count: 3,
      quote_count: 4,
      bookmark_count: 5,
      entities: { urls: [], media: [] },
      ...(tweet.replyTo ? { in_reply_to_status_id_str: tweet.replyTo } : {}),
      ...(quotedId ? { quoted_status_id_str: quotedId } : {}),
      ...(tweet.reposted ? { retweeted_status_result: { result: tweet.reposted } } : {}),
      ...tweet.legacy,
    },
    ...(tweet.quoted ? { quoted_status_result: { result: tweet.quoted } } : {}),
    ...tweet.extra,
  };
}

/** The wrapper Twitter puts around a tweet it shows with limited actions; its inner tweet has no type name. */
export function wrapped(result: Record<string, unknown>): Record<string, unknown> {
  const { __typename: _typename, ...inner } = result;
  return { __typename: "TweetWithVisibilityResults", tweet: inner, limitedActionResults: {} };
}

export function tombstoneResult(text: string): Record<string, unknown> {
  return { __typename: "TweetTombstone", tombstone: { text: { text } } };
}

export function tweetEntry(id: string, result: unknown, sortIndex = "1"): Record<string, unknown> {
  return {
    entryId: `tweet-${id}`,
    sortIndex,
    content: {
      entryType: "TimelineTimelineItem",
      itemContent: {
        itemType: "TimelineTweet",
        tweet_results: result === undefined ? {} : { result },
      },
    },
  };
}

/** The items of a conversation module, ending in a "show more" cursor when `showMore` is given. */
export function moduleItems(
  id: string,
  items: readonly { id: string; result: unknown }[],
  showMore?: string,
): Record<string, unknown>[] {
  const tweets = items.map((item) => ({
    entryId: `conversationthread-${id}-tweet-${item.id}`,
    item: { itemContent: { itemType: "TimelineTweet", tweet_results: { result: item.result } } },
  }));
  const cursor = {
    entryId: `conversationthread-${id}-cursor-showmore-1`,
    item: {
      itemContent: { itemType: "TimelineTimelineCursor", cursorType: "ShowMore", value: showMore },
    },
  };
  return showMore === undefined ? tweets : [...tweets, cursor];
}

/** A conversation module: replies Twitter groups under one entry. */
export function moduleEntry(
  id: string,
  items: readonly { id: string; result: unknown }[],
  showMore?: string,
): Record<string, unknown> {
  return {
    entryId: `conversationthread-${id}`,
    content: { entryType: "TimelineTimelineModule", items: moduleItems(id, items, showMore) },
  };
}

function timeline(entries: readonly unknown[]): Record<string, unknown>[] {
  return [{ type: "TimelineAddEntries", entries }];
}

export function likesPage(at: string, entries: readonly unknown[], id?: string): Archived {
  return {
    at,
    url: `${GRAPHQL}/Likes?variables=${encodeURIComponent(JSON.stringify({ userId: "7000" }))}`,
    body: {
      data: { user: { result: { timeline: { timeline: { instructions: timeline(entries) } } } } },
    },
    ...(id ? { id } : {}),
  };
}

export function bookmarksPage(at: string, entries: readonly unknown[], id?: string): Archived {
  return {
    at,
    url: `${GRAPHQL}/Bookmarks?variables=${encodeURIComponent(JSON.stringify({ count: 20 }))}`,
    body: { data: { bookmark_timeline_v2: { timeline: { instructions: timeline(entries) } } } },
    ...(id ? { id } : {}),
  };
}

export function detailPage(
  at: string,
  focalTweetId: string,
  entries: readonly unknown[],
  options: {
    id?: string;
    errors?: unknown[];
    status?: number;
    instructions?: unknown[];
    cursor?: string;
  } = {},
): Archived {
  const variables = { focalTweetId, ...(options.cursor ? { cursor: options.cursor } : {}) };
  return {
    at,
    url: `${GRAPHQL}/TweetDetail?variables=${encodeURIComponent(JSON.stringify(variables))}`,
    body: {
      data: {
        threaded_conversation_with_injections_v2: {
          instructions: options.instructions ?? timeline(entries),
        },
      },
      ...(options.errors ? { errors: options.errors } : {}),
    },
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.id ? { id: options.id } : {}),
  };
}

export function followingPage(at: string, users: readonly UserSpec[], id?: string): Archived {
  return {
    at,
    url: `${GRAPHQL}/Following?variables=${encodeURIComponent(JSON.stringify({ userId: "7000" }))}`,
    body: {
      data: {
        user: {
          result: {
            timeline: {
              timeline: {
                instructions: timeline(
                  users.map((user) => ({
                    entryId: `user-${user.id}`,
                    content: { itemContent: { user_results: { result: userResult(user) } } },
                  })),
                ),
              },
            },
          },
        },
      },
    },
    ...(id ? { id } : {}),
  };
}

/** A page of the v1.1 followers list. */
export function followersPage(at: string, users: readonly UserSpec[], id?: string): Archived {
  return {
    at,
    url: "https://x.com/i/api/1.1/followers/list.json?user_id=7000&count=100",
    body: {
      users: users.map((user) =>
        user.bare
          ? { id_str: user.id }
          : {
              id_str: user.id,
              screen_name: user.handle ?? `user${user.id}`,
              name: user.name ?? `User ${user.id}`,
              description: user.bio ?? `invented bio ${user.id}`,
            },
      ),
      next_cursor_str: "0",
    },
    ...(id ? { id } : {}),
  };
}

export interface EmbedSpec {
  id: string;
  author?: UserSpec;
  text?: string;
  likes?: number;
  longPost?: boolean;
  parent?: Record<string, unknown>;
  quoted?: Record<string, unknown>;
}

export function embedTweet(tweet: EmbedSpec): Record<string, unknown> {
  const author = tweet.author ?? { id: "9000" };
  return {
    __typename: "Tweet",
    id_str: tweet.id,
    text: tweet.text ?? `invented text ${tweet.id}`,
    lang: "en",
    created_at: "2026-12-21T10:00:00.000Z",
    favorite_count: tweet.likes ?? 1,
    conversation_count: 3,
    user: {
      id_str: author.id,
      screen_name: author.handle ?? `user${author.id}`,
      name: author.name ?? `User ${author.id}`,
      profile_image_url_https: `https://pbs.example/avatar/${author.id}.jpg`,
      is_blue_verified: false,
    },
    entities: { urls: [], media: [] },
    ...(tweet.longPost ? { note_tweet: { id: "invented-note" } } : {}),
    ...(tweet.parent
      ? { parent: tweet.parent, in_reply_to_status_id_str: tweet.parent["id_str"] }
      : {}),
    ...(tweet.quoted ? { quoted_tweet: tweet.quoted } : {}),
  };
}

/** An answer of the embed endpoint for `askedId`. */
export function embedAnswer(
  at: string,
  askedId: string,
  body: unknown,
  options: { status?: number; id?: string } = {},
): Archived {
  return {
    at,
    url: `https://cdn.syndication.twimg.com/tweet-result?id=${askedId}&lang=en&token=invented`,
    body,
    ...(options.status === undefined ? {} : { status: options.status }),
    ...(options.id ? { id: options.id } : {}),
  };
}

export function presentEntry(tweetId: string, sortIndex = "1"): Record<string, unknown> {
  return {
    tweetId,
    status: "present",
    firstSeen: "2026-12-20T10:00:00.000Z",
    lastSeen: "2026-12-20T10:00:00.000Z",
    sortIndex,
    events: [
      {
        type: "added",
        at: "2026-12-20T10:00:00.000Z",
        response: "2026/12/20/invented-Likes-00000000",
      },
    ],
  };
}

const TABLES = [
  "meta",
  "responses",
  "tweets",
  "users",
  "sightings",
  "video_renditions",
  "tombstones",
  "details",
  "embed_answers",
  "follow_pages",
  "follows",
  "collection_items",
  "context",
  "tweets_fts",
];

/** Every row of every table, each table in a fixed order, so two indexes compare whole. */
export function dumpIndex(storeDir: string): Record<string, unknown[]> {
  const db = new Database(path.join(storeDir, "index.sqlite"), { readonly: true });
  try {
    return Object.fromEntries(
      TABLES.map((table) => {
        const rows: unknown[] = db.prepare(`SELECT * FROM ${table}`).all();
        return [table, rows.map((row) => JSON.stringify(row)).toSorted()];
      }),
    );
  } finally {
    db.close();
  }
}

export function rowsOf(
  storeDir: string,
  sql: string,
  ...params: string[]
): Record<string, unknown>[] {
  const db = new Database(path.join(storeDir, "index.sqlite"), { readonly: true });
  try {
    return db.prepare<Record<string, unknown>, string[]>(sql).all(...params);
  } finally {
    db.close();
  }
}
