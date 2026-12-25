import { afterEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { expectFailure, validCookies } from "./twitter-client-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

const PRIMARY_QUERY_ID = "primary-query-id";
const HOME_FALLBACK_QUERY_ID = "edseUwk9sP5Phz__9TIRnA";
const GRAPHQL_PREFIX = "https://x.com/i/api/graphql/";
/** A payload value that must never reach an error message. */
const PAYLOAD_MARKER = "invented-handle-7f3a";

function urlOf(input: string | URL | Request): string {
  return input instanceof Request ? input.url : input.toString();
}

/** Serves `bodies[queryId]` for GraphQL requests and records the query IDs asked for. */
function serveByQueryId(bodies: Record<string, unknown>): string[] {
  const queryIds: string[] = [];
  const route = async (input: string | URL | Request): Promise<Response> => {
    const url = urlOf(input);
    const queryId = url.startsWith(GRAPHQL_PREFIX)
      ? (url.slice(GRAPHQL_PREFIX.length).split("/")[0] ?? "")
      : "";
    queryIds.push(queryId);
    return queryId in bodies
      ? Response.json(bodies[queryId])
      : new Response("Not found", { status: 404 });
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(route, { preconnect: globalThis.fetch.preconnect }),
  );
  return queryIds;
}

function clientWithPrimaryQueryId(): TwitterClient {
  const client = new TwitterClient({ cookies: validCookies });
  Object.defineProperty(client, "getQueryId", { value: async () => PRIMARY_QUERY_ID });
  vi.spyOn(client, "getCurrentUser").mockResolvedValue({
    success: true,
    user: { id: "1", username: "me", name: "Me" },
  });
  return client;
}

/** A home timeline body whose `instructions` is not an array. */
const misshapedHomeBody = {
  data: { home: { home_timeline_urt: { instructions: PAYLOAD_MARKER } } },
};

const tweetEntry = (id: string) => ({
  entryId: `tweet-${id}`,
  content: {
    itemContent: {
      tweet_results: {
        result: {
          __typename: "Tweet",
          rest_id: id,
          legacy: { full_text: "hello", created_at: "Mon Jan 06 00:00:00 +0000 2025" },
          core: {
            user_results: { result: { rest_id: "u1", legacy: { screen_name: "someone" } } },
          },
        },
      },
    },
  },
});

describe("timeline response decoding", () => {
  it("moves to the next query-ID candidate when a body does not match its schema", async () => {
    const queryIds = serveByQueryId({
      [PRIMARY_QUERY_ID]: misshapedHomeBody,
      [HOME_FALLBACK_QUERY_ID]: {
        data: { home: { home_timeline_urt: { instructions: [{ entries: [tweetEntry("10")] }] } } },
      },
    });

    const result = await clientWithPrimaryQueryId().getHomeTimeline(1);

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["10"]);
    expect(queryIds).toEqual([PRIMARY_QUERY_ID, HOME_FALLBACK_QUERY_ID]);
  });

  it("fails with the decode error, naming paths but no payload values, when no candidate matches", async () => {
    serveByQueryId({
      [PRIMARY_QUERY_ID]: misshapedHomeBody,
      [HOME_FALLBACK_QUERY_ID]: misshapedHomeBody,
    });

    const result = await clientWithPrimaryQueryId().getHomeTimeline(1);

    expect(result).toEqual({
      success: false,
      error:
        "HomeTimeline: response did not match schema (data.home.home_timeline_urt.instructions: invalid_type (expected array))",
    });
  });

  it("reports GraphQL errors beside a null `data`", async () => {
    serveByQueryId({
      [PRIMARY_QUERY_ID]: { data: null, errors: [{ message: "Something broke" }] },
      [HOME_FALLBACK_QUERY_ID]: { data: null, errors: [{ message: "Something broke" }] },
    });

    const result = await clientWithPrimaryQueryId().getHomeTimeline(1);

    expect(result).toEqual({ success: false, error: "Something broke" });
  });

  it("returns a Likes page that does not match its schema as the call's error", async () => {
    serveByQueryId({
      [PRIMARY_QUERY_ID]: {
        data: { user: { result: { timeline: { timeline: { instructions: PAYLOAD_MARKER } } } } },
      },
    });

    const result = await clientWithPrimaryQueryId().getLikes(1);

    expectFailure(result);
    expect(result.error).toBe(
      "Likes: response did not match schema (data.user.result.timeline.timeline.instructions: invalid_type (expected array))",
    );
    expect(result.error).not.toContain(PAYLOAD_MARKER);
  });
});
