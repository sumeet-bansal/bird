import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { ACCOUNT_CHECK_URL } from "../src/lib/account-check.js";
import type { ArchivedResponse } from "../src/lib/response-archive.js";
import { LedgerList } from "../src/lib/store/ledger-schema.js";
import type { EmbedClient, EmbedFetch } from "../src/lib/sync/embed.js";
import type { IndexBuildResult } from "../src/lib/store/index-build.js";
import { TweetContent, type TweetFacts } from "../src/lib/store/index-facts.js";
import type { StoreIndex } from "../src/lib/sync/index-port.js";
import { readListPage, type RecordedPage } from "../src/lib/sync/list-page.js";
import { FollowListName, type WalkedList } from "../src/lib/sync/lists.js";
import { moduleEntry, tweetEntry, tweetResult, userResult, wrapped } from "./store-fixtures.js";

/** Everything here is invented: ids, cursors, names and text. */

export const ACCOUNT = { id: "4200000000000000001", username: "invented_owner" };

/** The settings page of a signed-in account, as much of it as bird reads. */
export function accountPage(user: { id: string; username: string } = ACCOUNT): string {
  return `<html><script>{"session":{"user_id":"${user.id}"},"user":{"name":"Invented","screen_name":"${user.username}"}}</script></html>`;
}

/** A clock tests move by hand; `sleep` moves it, so paced code runs without waiting. */
export class FakeClock {
  private time: number;
  slept = 0;

  constructor(start = "2026-03-01T12:00:00.000Z") {
    this.time = Date.parse(start);
  }

  now = (): Date => new Date(this.time);

  sleep = async (ms: number): Promise<void> => {
    this.slept += ms;
    this.time += ms;
  };

  advance(ms: number): void {
    this.time += ms;
  }
}

export function tempStore(): string {
  return mkdtempSync(path.join(tmpdir(), "bird-store-"));
}

/** A tweet id from a small number. */
export function tid(n: number): string {
  return String(1_000_000_000_000_000_000n + BigInt(n));
}

/** A bookmark sort index whose high bits are `at`, so later saves rank higher. */
export function bookmarkRank(at: string, n = 0): string {
  return String((BigInt(Date.parse(at)) << 20n) + BigInt(n));
}

function thriftString(id: number, text: string): Buffer {
  const head = Buffer.alloc(7);
  head.writeUInt8(0x0b, 0);
  head.writeUInt16BE(id, 1);
  head.writeUInt32BE(text.length, 3);
  return Buffer.concat([head, Buffer.from(text, "latin1")]);
}

/** A Likes cursor carrying `rank` the way Twitter's do: a Thrift struct in base64. */
export function likesCursor(rank: number | string): string {
  const key = String(rank).padStart(19, "0");
  const i64 = Buffer.from([0x0a, 0, 1, 0, 0, 0, 0, 0, 0, 0, 1]);
  const i32 = Buffer.from([0x08, 0, 3, 0, 0, 0, 0]);
  const inner = Buffer.concat([i64, thriftString(2, key), i32, Buffer.from([0])]);
  return Buffer.concat([Buffer.from([0x0c, 0, 7]), inner, Buffer.from([0])]).toString("base64url");
}

type PageSpec = {
  /** Tweet ids for a save list, user ids for a follow list, in list order. */
  ids?: string[];
  /** Sort indexes beside `ids`; a counter when absent. */
  sortIndexes?: string[];
  bottom?: string | null;
  errors?: Array<{ code?: number; message: string } | null>;
  /** An entry no schema recognizes, as a page with a partial error may carry. */
  brokenEntry?: boolean;
};

function entriesOf(prefix: string, spec: PageSpec): unknown[] {
  const ids = spec.ids ?? [];
  const items = ids.map((id, index) => ({
    entryId: `${prefix}${id}`,
    sortIndex: spec.sortIndexes?.[index] ?? String(9000 - index),
    content: {
      entryType: "TimelineTimelineItem",
      ...(prefix === "user-"
        ? { itemContent: { user_results: { result: userResult({ id }) } } }
        : {}),
    },
  }));
  const cursor = (type: "Top" | "Bottom", value: string) => ({
    entryId: `cursor-${type.toLowerCase()}-${value}`,
    sortIndex: "1",
    content: { entryType: "TimelineTimelineCursor", cursorType: type, value },
  });
  return [
    ...items,
    ...(spec.brokenEntry ? [{ sortIndex: "1" }] : []),
    cursor("Top", "top-cursor"),
    ...(spec.bottom === null || spec.bottom === undefined ? [] : [cursor("Bottom", spec.bottom)]),
  ];
}

/** The response body of one page of `list`. */
export function pageBody(list: WalkedList, spec: PageSpec): string {
  const errors = spec.errors ? { errors: spec.errors } : {};
  const instructions = (prefix: string) => [
    { type: "TimelineAddEntries", entries: entriesOf(prefix, spec) },
  ];
  switch (list) {
    case LedgerList.Bookmarks:
      return JSON.stringify({
        data: { bookmark_timeline_v2: { timeline: { instructions: instructions("tweet-") } } },
        ...errors,
      });
    case LedgerList.Likes:
      return JSON.stringify({
        data: {
          user: { result: { timeline: { timeline: { instructions: instructions("tweet-") } } } },
        },
        ...errors,
      });
    case FollowListName.Followers:
      return JSON.stringify({
        users: (spec.ids ?? []).map((id) => ({ id_str: id, screen_name: `user${id}` })),
        next_cursor_str: spec.bottom ?? "0",
        ...errors,
      });
    case FollowListName.Following:
      return JSON.stringify({
        data: {
          user: { result: { timeline: { timeline: { instructions: instructions("user-") } } } },
        },
        ...errors,
      });
  }
}

/**
 * One entry of a home page: a tweet, a conversation as the ids of its tweets in order, an ad, or a
 * tweet whose author limits who can reply.
 */
export type HomeEntry = string | string[] | { ad: string } | { limited: string };

/** The response body of one home page, its bottom cursor `null` where the timeline ends. */
export function homeBody(entries: readonly HomeEntry[], bottom: string | null = null): string {
  const shown = (id: string) => ({ id, result: tweetResult({ id }) });
  const cursor = {
    entryId: "cursor-bottom-1",
    content: { entryType: "TimelineTimelineCursor", cursorType: "Bottom", value: bottom },
  };
  const instructions = [
    {
      type: "TimelineAddEntries",
      entries: [
        ...entries.map((entry) => {
          if (typeof entry === "string") {
            return tweetEntry(entry, shown(entry).result);
          }
          if (Array.isArray(entry)) {
            return moduleEntry(entry[0] ?? "", entry.map(shown));
          }
          if ("limited" in entry) {
            return tweetEntry(entry.limited, wrapped(shown(entry.limited).result));
          }
          return {
            ...tweetEntry(entry.ad, shown(entry.ad).result),
            entryId: `promoted-tweet-${entry.ad}`,
          };
        }),
        ...(bottom === null ? [] : [cursor]),
      ],
    },
  ];
  return JSON.stringify({ data: { home: { home_timeline_urt: { instructions } } } });
}

const OPERATIONS: Record<WalkedList, string> = {
  [LedgerList.Likes]: "Likes",
  [LedgerList.Bookmarks]: "Bookmarks",
  [FollowListName.Following]: "Following",
  [FollowListName.Followers]: "list.json",
};

function listUrl(list: WalkedList, cursor: string | null): string {
  if (list === FollowListName.Followers) {
    return `https://x.com/i/api/1.1/followers/list.json?count=100${cursor === null ? "" : `&cursor=${cursor}`}`;
  }
  const variables = JSON.stringify({ count: 20, ...(cursor === null ? {} : { cursor }) });
  return `https://x.com/i/api/graphql/inventedQueryId/${OPERATIONS[list]}?variables=${encodeURIComponent(variables)}`;
}

/** One page as a walk records it, built without touching disk. */
export function recorded(
  list: WalkedList,
  name: string,
  cursor: string | null,
  spec: PageSpec & { status?: number; at?: string },
): RecordedPage {
  const record: ArchivedResponse = {
    archivedAt: spec.at ?? "2026-03-01T12:00:00.000Z",
    method: "GET",
    url: listUrl(list, cursor),
    status: spec.status ?? 200,
    rateLimit: {},
    body: pageBody(list, spec),
  };
  return readListPage(list, name, record);
}

type Served = { status?: number; body: string; headers?: Record<string, string> };

const CursorVariablesSchema = z.object({ cursor: z.string().optional() });

/** The cursor a list request asks for; null for the head. */
export function requestCursor(url: URL | string): string | null {
  const { searchParams } = new URL(url);
  const variables: unknown = JSON.parse(searchParams.get("variables") ?? "{}");
  return CursorVariablesSchema.parse(variables).cursor ?? searchParams.get("cursor");
}
type Route = (url: URL, init: RequestInit) => Served | "no response" | undefined;

/**
 * A stand-in for Twitter: the `fetch` a test client sends through. Routes answer in order of
 * registration, and every request is kept for assertions.
 */
export class FakeTwitter {
  readonly requests: Array<{ url: URL; method: string; operation: string }> = [];
  /** Requests no route answered. The client reads one as a network failure, so tests check this. */
  readonly unexpected: string[] = [];
  private readonly routes: Route[] = [];

  route(route: Route): this {
    this.routes.push(route);
    return this;
  }

  /** Answers the account check as a healthy session of `ACCOUNT`. */
  account(user: { id: string; username: string } = ACCOUNT): this {
    return this.route((url) =>
      url.href === ACCOUNT_CHECK_URL ? { body: accountPage(user) } : undefined,
    );
  }

  /** Serves `list` as pages keyed by request cursor; the head is `null`. */
  list(list: WalkedList, pages: Map<string | null, Served>): this {
    return this.route((url) => {
      if (url.pathname.split("/").at(-1) !== OPERATIONS[list]) {
        return undefined;
      }
      return pages.get(requestCursor(url));
    });
  }

  /** What the routes serve for `url`, for one stand-in that falls back on another. */
  answer(url: URL): Served | undefined {
    const served = this.routes.map((route) => route(url, {})).find((answer) => answer);
    return served === "no response" ? undefined : served;
  }

  count(operation: string): number {
    return this.requests.filter((request) => request.operation === operation).length;
  }

  fetch: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      const operation = url.pathname.split("/").at(-1) ?? "";
      this.requests.push({ url, method: (init.method ?? "GET").toUpperCase(), operation });
      for (const route of this.routes) {
        const served = route(url, init);
        if (served === "no response") {
          throw new Error("connection reset");
        }
        if (served) {
          return new Response(served.body, {
            status: served.status ?? 200,
            headers: served.headers ?? {},
          });
        }
      }
      this.unexpected.push(url.href);
      throw new Error(`FakeTwitter has no route for ${operation}`);
    },
    { preconnect: (): void => undefined },
  );
}

/** Serves a list of `ids` as pages of `size`, with a last page that has no next cursor. */
export function pagesOf(
  list: WalkedList,
  ids: string[],
  options: { size?: number; ranks?: Map<string, string> } = {},
): Map<string | null, Served> {
  const size = options.size ?? 2;
  const pages = new Map<string | null, Served>();
  const cursorAt = (index: number): string =>
    list === LedgerList.Likes ? likesCursor(1000 - index) : `${list}-cursor-${index}`;
  for (let start = 0; start < Math.max(ids.length, 1); start += size) {
    const slice = ids.slice(start, start + size);
    const last = start + size >= ids.length;
    pages.set(start === 0 ? null : cursorAt(start), {
      body: pageBody(list, {
        ids: slice,
        ...(options.ranks ? { sortIndexes: slice.map((id) => options.ranks?.get(id) ?? "1") } : {}),
        bottom: last ? null : cursorAt(start + size),
      }),
    });
  }
  return pages;
}

export const NO_FACTS: TweetFacts = {
  content: TweetContent.None,
  truncated: false,
  unavailable: false,
  publishedAt: null,
  conversationAt: null,
  embedAnswered: false,
  inReplyTo: null,
  quotes: null,
  threadCursor: null,
};

/** An index double: tests set what it holds, and count its updates. */
export class FakeIndex implements StoreIndex {
  readonly held = new Map<string, TweetFacts>();
  updates = 0;
  rebuilds = 0;
  /** Called on each update, for a test that indexes what a run fetched. */
  onUpdate: (() => void) | undefined;

  update(): Pick<IndexBuildResult, "problemResponses"> {
    this.updates += 1;
    this.onUpdate?.();
    return { problemResponses: [] };
  }

  rebuild(): IndexBuildResult {
    this.rebuilds += 1;
    return {
      changed: true,
      rebuilt: true,
      responsesRead: 0,
      problems: 0,
      problemResponses: [],
      bareUsers: 0,
      tweets: 0,
      users: 0,
      saves: 0,
      tombstones: 0,
    };
  }

  close(): void {}

  facts(tweetId: string): TweetFacts | undefined {
    return this.held.get(tweetId);
  }

  /** Holds every tweet of `ids` as fully fetched, so a run plans nothing for them. */
  settle(ids: string[]): this {
    for (const id of ids) {
      this.held.set(id, {
        ...NO_FACTS,
        content: TweetContent.LoggedIn,
        conversationAt: "2026-02-01T00:00:00.000Z",
      });
    }
    return this;
  }
}

/** grok.com for a job that has no business there. */
export const noGrok = (): never => {
  throw new Error("this job reads nothing from grok.com");
};

/** An embed endpoint double answering from a table; unknown tweets are "not found". */
export class FakeEmbed implements EmbedClient {
  readonly asked: string[] = [];
  readonly answers = new Map<string, { status: number; body: string } | "silent">();

  constructor() {
    this.tweet("20");
  }

  tweet(id: string): this {
    this.answers.set(id, {
      status: 200,
      body: JSON.stringify({ __typename: "Tweet", id_str: id, text: "invented text" }),
    });
    return this;
  }

  async fetchTweet(tweetId: string): Promise<EmbedFetch> {
    this.asked.push(tweetId);
    const url = `https://cdn.syndication.twimg.com/tweet-result?id=${tweetId}`;
    const answer = this.answers.get(tweetId) ?? { status: 404, body: "" };
    return answer === "silent"
      ? { answered: false, url, error: "timeout" }
      : { answered: true, url, ...answer };
  }
}

/**
 * A conversation answered while the account is locked, in the shape Twitter sends: HTTP 200, most
 * of the conversation in `data`, and one error 326 for each part it withheld, whose path points
 * deep into the page. The words are invented; `message` is each error's.
 */
export function lockedConversationBody(
  message = "Authorization: Denied: this account is temporarily locked. (invented wording)",
): string {
  const bounce = { bounce_location: "https://example.com/account/access", sub_error_code: 0 };
  const kind = { code: 326, kind: "Permissions", name: "AuthorizationError", source: "Client" };
  const shown = {
    __typename: "Tweet",
    rest_id: tid(900),
    core: {
      user_results: {
        result: { rest_id: tid(1), legacy: { screen_name: "invented", name: "Invented" } },
      },
    },
    legacy: { full_text: "invented text", conversation_id_str: tid(900) },
  };
  const entry = (index: number) => ({
    entryId: `conversationthread-${tid(900 + index)}`,
    content: {
      items: [{ item: { itemContent: { tweet_results: index === 0 ? { result: shown } : {} } } }],
    },
  });
  return JSON.stringify({
    data: {
      threaded_conversation_with_injections_v2: {
        instructions: [
          { type: "TimelineClearCache" },
          { type: "TimelineAddEntries", entries: [0, 1, 2].map(entry) },
        ],
      },
    },
    errors: [1, 2].map((index) => ({
      message,
      locations: [{ line: 10, column: 3 }],
      path: [
        "threaded_conversation_with_injections_v2",
        "instructions",
        1,
        "entries",
        index,
        "content",
        "items",
        0,
        "item",
        "itemContent",
        "tweet_results",
        "result",
        "inventedField",
      ],
      extensions: { ...kind, bounce, tracing: { trace_id: "0" } },
      ...kind,
      bounce,
      tracing: { trace_id: "0" },
    })),
  });
}
