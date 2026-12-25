import { afterEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { expectFailure, validCookies } from "./twitter-client-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const PRIMARY_QUERY_ID = "primary-query-id";

function urlOf(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input.toString();
}

/** Serve every request through `route` and pin every operation's current query ID. */
function clientRoutedThrough(route: (url: string) => Response): {
  client: TwitterClient;
  urls: string[];
} {
  const urls: string[] = [];
  const handler = async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    urls.push(url);
    return route(url);
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: globalThis.fetch.preconnect }),
  );
  const client = new TwitterClient({ cookies: validCookies });
  Object.defineProperty(client, "getQueryId", { value: async () => PRIMARY_QUERY_ID });
  return { client, urls };
}

describe("mutation response decoding", () => {
  it("fails a tweet whose CreateTweet body is not JSON", async () => {
    const { client } = clientRoutedThrough(() => new Response("<html>", { status: 200 }));

    const result = await client.tweet("Hello");

    expectFailure(result);
    expect(result.error).toBe("CreateTweet: response body is not valid JSON");
  });

  it("fails a tweet whose CreateTweet body does not match its schema, naming only the path", async () => {
    const { client } = clientRoutedThrough(() => Response.json({ errors: "rate limited" }));

    const result = await client.tweet("Hello");

    expectFailure(result);
    expect(result.error).toBe(
      "CreateTweet: response did not match schema (errors: invalid_type (expected array))",
    );
  });

  it("falls back to statuses/update.json when code 226 comes beside a null tweet result", async () => {
    const { client, urls } = clientRoutedThrough((url) =>
      url.includes("statuses/update.json")
        ? Response.json({ id_str: "55" })
        : Response.json({
            data: { create_tweet: { tweet_results: { result: null } } },
            errors: [{ message: "Automated", code: 226 }],
          }),
    );

    const result = await client.tweet("Hello");

    expect(result).toEqual({ success: true, tweetId: "55" });
    expect(urls.some((url) => url.includes("statuses/update.json"))).toBe(true);
  });

  // Fields the caller never reads, each in a shape the shared node schemas reject.
  const unreadTweetFields: Array<Record<string, unknown>> = [
    { legacy: 5 },
    { core: { user_results: { result: null } } },
    { __typename: 7, note_tweet: [] },
  ];
  const unreadUserFields: Array<Record<string, unknown>> = [
    { is_blue_verified: "yes" },
    { core: 5, avatar: [] },
    { legacy: { screen_name: "someone", followers_count: "many" } },
  ];

  it.each(unreadTweetFields)(
    "succeeds a tweet whose created result carries unread field(s) %o",
    async (oddFields) => {
      const { client, urls } = clientRoutedThrough(() =>
        Response.json({
          data: { create_tweet: { tweet_results: { result: { rest_id: "77", ...oddFields } } } },
        }),
      );

      const result = await client.tweet("Hello");

      expect(result).toEqual({ success: true, tweetId: "77" });
      expect(urls.filter((url) => url.includes("/CreateTweet"))).toHaveLength(1);
    },
  );

  it.each(unreadUserFields)(
    "succeeds a GraphQL follow whose user carries unread field(s) %o",
    async (oddFields) => {
      const { client, urls } = clientRoutedThrough((url) =>
        url.includes("/friendships/")
          ? new Response("unavailable", { status: 503 })
          : Response.json({
              data: {
                user: {
                  result: { rest_id: "1", legacy: { screen_name: "someone" }, ...oddFields },
                },
              },
            }),
      );
      vi.spyOn(client, "getCurrentUser").mockResolvedValue({
        success: true,
        user: { id: "1", username: "me", name: "Me" },
      });

      const result = await client.follow("1");

      expect(result).toEqual({ success: true, userId: "1", username: "someone" });
      expect(urls.filter((url) => url.includes("/CreateFriendship"))).toHaveLength(1);
    },
  );

  it("fails an upload whose INIT body carries a media id of the wrong type", async () => {
    const { client } = clientRoutedThrough(() => Response.json({ media_id: true }));

    const result = await client.uploadMedia({ data: new Uint8Array([1]), mimeType: "image/png" });

    expect(result).toEqual({
      success: false,
      error: "media/upload INIT: response did not match schema (media_id: invalid_union)",
    });
  });

  it("succeeds a GraphQL follow whose user result is null", async () => {
    const { client, urls } = clientRoutedThrough((url) =>
      url.includes("/friendships/")
        ? new Response("unavailable", { status: 503 })
        : Response.json({ data: { user: { result: null } } }),
    );
    vi.spyOn(client, "getCurrentUser").mockResolvedValue({
      success: true,
      user: { id: "1", username: "me", name: "Me" },
    });

    const result = await client.follow("1");

    expect(result).toEqual({ success: true, userId: undefined, username: undefined });
    expect(urls.filter((url) => url.includes("/CreateFriendship"))).toHaveLength(1);
  });

  it("moves a GraphQL follow on to the next query ID when a body does not match its schema", async () => {
    const { client, urls } = clientRoutedThrough((url) => {
      if (url.includes("/friendships/")) {
        return new Response("unavailable", { status: 503 });
      }
      return url.includes(`/${PRIMARY_QUERY_ID}/`)
        ? Response.json({ data: { user: { result: { rest_id: 1 } } } })
        : Response.json({
            data: { user: { result: { rest_id: "1", legacy: { screen_name: "someone" } } } },
          });
    });
    vi.spyOn(client, "getCurrentUser").mockResolvedValue({
      success: true,
      user: { id: "1", username: "me", name: "Me" },
    });

    const result = await client.follow("1");

    expect(result).toEqual({ success: true, userId: "1", username: "someone" });
    const friendshipUrls = urls.filter((url) => url.includes("/CreateFriendship"));
    expect(friendshipUrls).toHaveLength(2);
    expect(friendshipUrls[0]).toContain(`/${PRIMARY_QUERY_ID}/CreateFriendship`);
    expect(friendshipUrls[1]).not.toContain(`/${PRIMARY_QUERY_ID}/`);
  });
});
