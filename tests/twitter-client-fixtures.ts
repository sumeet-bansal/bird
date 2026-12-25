import { expect } from "bun:test";
import type { TwitterClient } from "../src/lib/twitter-client.js";
import type {
  FollowingResult,
  GraphqlMediaEntity,
  GraphqlTweetResult,
  TweetResult,
} from "../src/lib/twitter-client-types.js";

type HeadersInit = ConstructorParameters<typeof Headers>[0];

export const validCookies = {
  authToken: "test_auth_token",
  ct0: "test_ct0_token",
  cookieHeader: "auth_token=test_auth_token; ct0=test_ct0_token",
  source: "test",
};

/** Standard Response-like GraphQL fixture: always has numeric status and text(). */
export function graphqlResponse(
  payload: unknown,
  init: { status?: number; ok?: boolean; headers?: HeadersInit; body?: string } = {},
): {
  ok: boolean;
  status: number;
  headers: Headers;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
} {
  const status = init.status ?? 200;
  const body = init.body ?? JSON.stringify(payload);
  return {
    ok: init.ok ?? (status >= 200 && status < 300),
    status,
    headers: new Headers(init.headers),
    text: async () => body,
    json: async () => payload,
  };
}

/** Fill a json-only test mock into a standard Response-like object. */
export function asGraphqlResponse(mock: {
  ok?: boolean;
  status?: number;
  json?: () => Promise<unknown>;
  text?: () => Promise<string>;
  headers?: HeadersInit;
}): {
  ok: boolean;
  status: number;
  headers: Headers;
  text: () => Promise<string>;
  json: () => Promise<unknown>;
} {
  const status = mock.status ?? 200;
  const json = mock.json ?? (async () => ({}));
  return {
    ok: mock.ok ?? (status >= 200 && status < 300),
    status,
    headers: new Headers(mock.headers),
    json,
    text: mock.text ?? (async () => JSON.stringify(await json())),
  };
}

/**
 * Install a test double as `global.fetch`. Doubles resolve Response-like fixtures rather than
 * real `Response`s, so this is the one place a double is declared to be `fetch`.
 */
export function asFetch(double: (...args: never[]) => unknown): typeof fetch {
  return double as typeof fetch;
}

/** The `data` member of a successful `fetchTweetDetail`, as far as the tests read it. */
type TweetDetailData = {
  tweetResult?: { result?: GraphqlTweetResult };
  threaded_conversation_with_injections_v2?: { instructions?: unknown[] };
};

/**
 * The private and protected TwitterClient members the tests stub or call, with the signatures
 * src declares for them.
 */
export type TwitterClientPrivate = TwitterClient & {
  quoteDepth: number;
  sleep: (ms: number) => Promise<void>;
  refreshQueryIds: () => Promise<void>;
  fetchWithTimeout: (url: string, init: RequestInit) => Promise<Response>;
  ensureClientUserId: () => Promise<void>;
  getBaseHeaders: () => Record<string, string>;
  getTweetDetailQueryIds: () => Promise<string[]>;
  getSearchTimelineQueryIds: () => Promise<string[]>;
  getLikesQueryIds: () => Promise<string[]>;
  getBookmarksQueryIds: () => Promise<string[]>;
  getBookmarkFolderQueryIds: () => Promise<string[]>;
  getFollowingQueryIds: () => Promise<string[]>;
  getFollowersQueryIds: () => Promise<string[]>;
  getListTimelineQueryIds: () => Promise<string[]>;
  getListOwnershipsQueryIds: () => Promise<string[]>;
  getListMembershipsQueryIds: () => Promise<string[]>;
  getFollowingViaRest: (userId: string, count: number, cursor?: string) => Promise<FollowingResult>;
  fetchUserArticlePlainText: (
    userId: string,
    tweetId: string,
  ) => Promise<{ title?: string; plainText?: string }>;
  fetchTweetDetail: (
    tweetId: string,
    cursor?: string,
  ) => Promise<{ success: true; data: TweetDetailData } | { success: false; error: string }>;
  postStatusUpdate: (input: {
    text: string;
    inReplyToTweetId?: string;
    mediaIds?: string[];
  }) => Promise<TweetResult>;
};

/**
 * A raw tweet as the json-full fixtures build it: the GraphQL fields src models, plus the
 * entities it passes through in `_raw` without modelling.
 */
export type RawFixtureTweet = GraphqlTweetResult & {
  entities?: {
    hashtags?: Array<{ text: string }>;
    urls?: Array<{ url: string; expanded_url: string }>;
  };
  extended_entities?: { media?: GraphqlMediaEntity[] };
};

/** Read a mapped tweet's `_raw` with the fields the json-full fixtures add. */
export function rawFixtureTweet(raw: GraphqlTweetResult | undefined): RawFixtureTweet | undefined {
  return raw;
}

/** Expose a client's private members to a test that stubs or calls them. */
export function privateClient(client: TwitterClient): TwitterClientPrivate {
  return client as TwitterClientPrivate;
}

/** Assert a result failed, narrowing it to its failure variant. */
export function expectFailure<T extends { success: boolean }>(
  result: T,
): asserts result is Extract<T, { success: false }> {
  expect(result.success).toBe(false);
}

/** Assert a result succeeded, narrowing it to its success variant. */
export function expectSuccess<T extends { success: boolean }>(
  result: T,
): asserts result is Extract<T, { success: true }> {
  expect(result.success).toBe(true);
}

/** Assert a value is present and return it, narrowed past `undefined`. */
export function expectDefined<T>(value: T | undefined): T {
  expect(value).toBeDefined();
  if (value === undefined) {
    throw new Error("expected a value");
  }
  return value;
}
