import { afterEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { validCookies } from "./twitter-client-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const PRIMARY_QUERY_ID = "primary-query-id";
const GRAPHQL_PREFIX = "https://x.com/i/api/graphql/";

function urlOf(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input.toString();
}

function graphqlQueryIdOf(url: string): string | undefined {
  return url.startsWith(GRAPHQL_PREFIX)
    ? url.slice(GRAPHQL_PREFIX.length).split("/")[0]
    : undefined;
}

interface FallbackCase {
  name: string;
  operation: string;
  /** The operation's first fallback: the candidate tried after the primary answers 404. */
  fallbackQueryId: string;
  /** A payload the caller's handler accepts as a finished, successful page. */
  payload: unknown;
  call: (client: TwitterClient) => Promise<{ success: boolean }>;
}

const cases: FallbackCase[] = [
  {
    name: "follow",
    operation: "CreateFriendship",
    fallbackQueryId: "8h9JVdV8dlSyqyRDJEPCsA",
    payload: { data: { user: { result: { rest_id: "1", legacy: { screen_name: "someone" } } } } },
    call: (client) => client.follow("1"),
  },
  {
    name: "unfollow",
    operation: "DestroyFriendship",
    fallbackQueryId: "ppXWuagMNXgvzx6WoXBW0Q",
    payload: { data: { user: { result: { rest_id: "1", legacy: { screen_name: "someone" } } } } },
    call: (client) => client.unfollow("1"),
  },
  {
    name: "getHomeTimeline",
    operation: "HomeTimeline",
    fallbackQueryId: "edseUwk9sP5Phz__9TIRnA",
    payload: { data: {} },
    call: (client) => client.getHomeTimeline(1),
  },
  {
    name: "getHomeLatestTimeline",
    operation: "HomeLatestTimeline",
    fallbackQueryId: "iOEZpOdfekFsxSlPQCQtPg",
    payload: { data: {} },
    call: (client) => client.getHomeLatestTimeline(1),
  },
  {
    name: "search",
    operation: "SearchTimeline",
    fallbackQueryId: "M1jEez78PEfVfbQLvlWMvQ",
    payload: { data: {} },
    call: (client) => client.search("bird", 1),
  },
  {
    name: "getOwnedLists",
    operation: "ListOwnerships",
    fallbackQueryId: "wQcOSjSQ8NtgxIwvYl1lMg",
    payload: { data: {} },
    call: (client) => client.getOwnedLists(),
  },
  {
    name: "getListMemberships",
    operation: "ListMemberships",
    fallbackQueryId: "BlEXXdARdSeL_0KyKHHvvg",
    payload: { data: {} },
    call: (client) => client.getListMemberships(),
  },
  {
    name: "getListTimeline",
    operation: "ListLatestTweetsTimeline",
    fallbackQueryId: "2TemLyqrMpTeAmysdbnVqw",
    payload: { data: {} },
    call: (client) => client.getListTimeline("1", 1),
  },
  {
    name: "getBookmarks",
    operation: "Bookmarks",
    fallbackQueryId: "RV1g3b8n_SGOHwkqKYSCFw",
    payload: { data: {} },
    call: (client) => client.getBookmarks(1),
  },
  {
    name: "getBookmarkFolderTimeline",
    operation: "BookmarkFolderTimeline",
    fallbackQueryId: "KJIQpsvxrTfRIlbaRIySHQ",
    payload: { data: {} },
    call: (client) => client.getBookmarkFolderTimeline("1", 1),
  },
  {
    name: "getUserIdByUsername",
    operation: "UserByScreenName",
    fallbackQueryId: "xc8f1g7BYqr6VTzTbvNlGw",
    payload: { data: { user: { result: { rest_id: "1", legacy: { screen_name: "someone" } } } } },
    call: (client) => client.getUserIdByUsername("someone"),
  },
  {
    name: "getUserProfile",
    operation: "UserByScreenName",
    fallbackQueryId: "xc8f1g7BYqr6VTzTbvNlGw",
    payload: { data: { user: { result: { rest_id: "1", legacy: { screen_name: "someone" } } } } },
    call: (client) => client.getUserProfile("someone"),
  },
  {
    name: "getUserAboutAccount",
    operation: "AboutAccountQuery",
    fallbackQueryId: "zs_jFPFT78rBpXv9Z3U2YQ",
    payload: {
      data: { user_result_by_screen_name: { result: { about_profile: { source: "web" } } } },
    },
    call: (client) => client.getUserAboutAccount("someone"),
  },
  {
    name: "getUserTweets",
    operation: "UserTweets",
    fallbackQueryId: "Wms1GvIiHXAPBaCr9KblaA",
    payload: { data: {} },
    call: (client) => client.getUserTweets("1", 1),
  },
  {
    name: "getFollowing",
    operation: "Following",
    fallbackQueryId: "BEkNpEt5pNETESoqMsTEGA",
    payload: { data: {} },
    call: (client) => client.getFollowing("1"),
  },
  {
    name: "getFollowers",
    operation: "Followers",
    fallbackQueryId: "kuFUYP9eV1FPoEy4N-pi7w",
    payload: { data: {} },
    call: (client) => client.getFollowers("1"),
  },
];

describe("query-ID fallback", () => {
  it.each(cases)(
    "$name moves on to the next candidate when the current query ID answers 404",
    async ({ operation, fallbackQueryId, payload, call }) => {
      const graphqlQueryIds: string[] = [];
      const route = async (input: string | URL | Request): Promise<Response> => {
        const queryId = graphqlQueryIdOf(urlOf(input));
        if (queryId === undefined) {
          // REST paths some callers try first (follow) or fall back to: unavailable.
          return new Response("unavailable", { status: 503 });
        }
        graphqlQueryIds.push(queryId);
        return queryId === PRIMARY_QUERY_ID
          ? new Response("Not found", { status: 404 })
          : Response.json(payload);
      };
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockImplementation(Object.assign(route, { preconnect: globalThis.fetch.preconnect }));

      const client = new TwitterClient({ cookies: validCookies });
      // The runtime cache's current ID for every operation is one X no longer serves.
      Object.defineProperty(client, "getQueryId", { value: async () => PRIMARY_QUERY_ID });
      vi.spyOn(client, "getCurrentUser").mockResolvedValue({
        success: true,
        user: { id: "1", username: "me", name: "Me" },
      });

      const result = await call(client);

      expect(result.success).toBe(true);
      expect(graphqlQueryIds).toEqual([PRIMARY_QUERY_ID, fallbackQueryId]);
      const urls = fetchSpy.mock.calls.map(([input]) => urlOf(input));
      expect(urls.filter((url) => graphqlQueryIdOf(url) !== undefined)).toEqual(
        graphqlQueryIds.map((queryId) => expect.stringContaining(`/${queryId}/${operation}`)),
      );
    },
  );
});

describe("bookmark folder query-ID fallback", () => {
  it("refreshes query IDs when only the pass with `count` saw a 404", async () => {
    const requests: Array<{ queryId: string; withCount: boolean }> = [];
    const route = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(urlOf(input));
      const queryId = graphqlQueryIdOf(url.toString()) ?? "";
      const withCount = (url.searchParams.get("variables") ?? "").includes('"count"');
      requests.push({ queryId, withCount });
      if (!withCount) {
        return new Response("bad request", { status: 400 });
      }
      return queryId === PRIMARY_QUERY_ID
        ? new Response("Not found", { status: 404 })
        : new Response('Variable "$count" is not defined', { status: 400 });
    };
    vi.spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(route, { preconnect: globalThis.fetch.preconnect }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    Object.defineProperty(client, "getQueryId", { value: async () => PRIMARY_QUERY_ID });
    let refreshes = 0;
    Object.defineProperty(client, "refreshQueryIds", {
      value: async () => {
        refreshes += 1;
      },
    });

    const result = await client.getBookmarkFolderTimeline("1", 1);

    expect(result).toEqual({ success: false, error: "HTTP 400: bad request" });
    // Count pass: primary 404, fallback rejects `count`; the pass without it fails on the primary.
    // The count pass's 404 asks for one refresh, which repeats all three requests.
    const onePass = [
      { queryId: PRIMARY_QUERY_ID, withCount: true },
      { queryId: "KJIQpsvxrTfRIlbaRIySHQ", withCount: true },
      { queryId: PRIMARY_QUERY_ID, withCount: false },
    ];
    expect(requests).toEqual([...onePass, ...onePass]);
    expect(refreshes).toBe(1);
  });
});
