import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { readFailureJson } from "../src/commands/read.js";
import {
  classifyHttpFailure,
  classifyMissingTweet,
  ReadFailureKind,
  ReadFailureReason,
  responseMentionsTweet,
} from "../src/lib/tweet-read-failure.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { asFetch, graphqlResponse, validCookies } from "./twitter-client-fixtures.js";

const errors = (...codes: number[]) =>
  JSON.stringify({ errors: codes.map((code) => ({ message: `code ${code}`, code })) });

describe("classifyHttpFailure", () => {
  it.each([
    [429, "", ReadFailureKind.RateLimited],
    [401, "", ReadFailureKind.Auth],
    [403, "", ReadFailureKind.Auth],
    [403, errors(353), ReadFailureKind.Auth],
    [403, errors(88), ReadFailureKind.RateLimited],
    [403, errors(200), ReadFailureKind.Transient],
    [404, "", ReadFailureKind.Transient],
    [500, "oops", ReadFailureKind.Transient],
    [500, errors(32), ReadFailureKind.Auth],
    // A 429, 401 or 404 decides by status, whatever code it carries.
    [429, errors(89), ReadFailureKind.RateLimited],
    [401, errors(88), ReadFailureKind.Auth],
    [404, errors(32), ReadFailureKind.Transient],
  ])("HTTP %d %s is %s", (status, body, kind) => {
    expect(classifyHttpFailure(status, body).kind).toBe(kind);
  });

  it("names a 404 as a stale query ID, not a missing tweet", () => {
    expect(classifyHttpFailure(404, "")).toMatchObject({
      reason: ReadFailureReason.QueryIdNotFound,
      status: 404,
    });
  });
});

describe("classifyMissingTweet", () => {
  const evidence = (
    result: Parameters<typeof classifyMissingTweet>[0]["result"],
    emptySlot: boolean,
    mentionedElsewhere: boolean,
    graphqlErrors: Parameters<typeof classifyMissingTweet>[0]["errors"] = [],
  ) => ({ result, emptySlot, mentionedElsewhere, errors: graphqlErrors, status: 200 });
  const tombstone = (text: string) => ({
    __typename: "TweetTombstone",
    tombstone: { text: { text } },
  });

  it.each([
    ["This Post is from a suspended account. Learn more", ReadFailureKind.Unavailable, "Suspended"],
    [
      "You're unable to view this Post because this account owner limits who can view their Posts.",
      ReadFailureKind.Unavailable,
      "Protected",
    ],
    ["This Post has been withheld in your country.", ReadFailureKind.Unavailable, "Withheld"],
    ["This Post was deleted by the Post author.", ReadFailureKind.NotFound, "Deleted"],
    ["This Post is unavailable.", ReadFailureKind.Unavailable, "Tombstone"],
  ])("tombstone %p is %s/%s", (text, kind, reason) => {
    expect(classifyMissingTweet(evidence(tombstone(text), true, false))).toMatchObject({
      kind,
      reason,
    });
  });

  it("strips Learn more from the message and treats a textless tombstone as parse", () => {
    expect(
      classifyMissingTweet(
        evidence(tombstone("This Post is from a suspended account. Learn more"), true, false),
      ).message,
    ).toBe("This Post is from a suspended account.");
    expect(classifyMissingTweet(evidence(tombstone(""), true, false)).kind).toBe(
      ReadFailureKind.Parse,
    );
  });

  it("lets a rate-limit or auth code win over a tombstone or unavailable result", () => {
    const rateLimited = [{ message: "Rate limit", code: 88 }];
    expect(
      classifyMissingTweet(
        evidence(tombstone("This Post was deleted by the Post author."), true, false, rateLimited),
      ).kind,
    ).toBe(ReadFailureKind.RateLimited);
    expect(
      classifyMissingTweet(
        evidence({ __typename: "TweetUnavailable" }, true, false, [
          { message: "Bad token", code: 89 },
        ]),
      ).kind,
    ).toBe(ReadFailureKind.Auth);
    // An unrelated partial error leaves the tombstone's verdict standing.
    expect(
      classifyMissingTweet(
        evidence(tombstone("This Post was deleted by the Post author."), true, false, [
          { message: "partial", code: 37 },
        ]),
      ).kind,
    ).toBe(ReadFailureKind.NotFound);
  });

  it("keeps Twitter's label for an unavailable result", () => {
    expect(
      classifyMissingTweet(
        evidence({ __typename: "TweetUnavailable", reason: "NsfwLoggedOut" }, true, false),
      ),
    ).toMatchObject({ kind: ReadFailureKind.Unavailable, reason: "NsfwLoggedOut" });
  });

  it("lets GraphQL errors beside an empty slot or an unmappable result decide the kind", () => {
    for (const result of [undefined, { rest_id: "1" }]) {
      expect(
        classifyMissingTweet(evidence(result, true, false, [{ message: "Rate limit", code: 88 }])),
      ).toMatchObject({ kind: ReadFailureKind.RateLimited, status: 200 });
    }
  });

  it("calls an empty focal slot not_found only when the id appears nowhere else", () => {
    expect(classifyMissingTweet(evidence(undefined, true, false)).kind).toBe(
      ReadFailureKind.NotFound,
    );
    expect(classifyMissingTweet(evidence(undefined, true, true)).kind).toBe(ReadFailureKind.Parse);
    expect(classifyMissingTweet(evidence(undefined, false, false)).kind).toBe(
      ReadFailureKind.Parse,
    );
  });
});

describe("responseMentionsTweet", () => {
  it("finds a rest_id at any depth", () => {
    expect(responseMentionsTweet({ a: [{ b: { rest_id: "7" } }] }, "7")).toBe(true);
    expect(responseMentionsTweet({ a: [{ b: { rest_id: "8" } }] }, "7")).toBe(false);
  });
});

describe("readFailureJson", () => {
  it("prints nulls for the missing reason and status", () => {
    expect(JSON.parse(readFailureJson({ kind: ReadFailureKind.Parse, message: "m" }))).toEqual({
      error: { kind: "parse", reason: null, status: null, message: "m" },
    });
  });
});

describe("TwitterClient getTweet failures", () => {
  const originalFetch = global.fetch;
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });
  afterEach(() => {
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  const conversation = (entries: unknown[]) => ({
    data: { threaded_conversation_with_injections_v2: { instructions: [{ entries }] } },
  });

  it("reads a suspended-account tombstone in the focal slot", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        conversation([
          {
            entryId: "tweet-900",
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    __typename: "TweetTombstone",
                    tombstone: {
                      text: { text: "This Post is from a suspended account. Learn more" },
                    },
                  },
                },
              },
            },
          },
        ]),
      ),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("900");
    expect(result.success).toBe(false);
    expect(result.failure).toMatchObject({
      kind: ReadFailureKind.Unavailable,
      reason: ReadFailureReason.Suspended,
    });
  });

  it("reads an empty focal slot as not_found", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        conversation([{ entryId: "tweet-901", content: { itemContent: { tweet_results: {} } } }]),
      ),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("901");
    expect(result.failure).toMatchObject({
      kind: ReadFailureKind.NotFound,
      reason: ReadFailureReason.Missing,
    });
  });

  it("reads a focal slot missing its tweet_results as parse, not not_found", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(conversation([{ entryId: "tweet-904", content: { itemContent: {} } }])),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("904");
    expect(result.failure?.kind).toBe(ReadFailureKind.Parse);
  });

  it("reads a focal slot whose tweet_results has an unknown shape as parse", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        conversation([
          { entryId: "tweet-906", content: { itemContent: { tweet_results: { novel: true } } } },
        ]),
      ),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("906");
    expect(result.failure?.kind).toBe(ReadFailureKind.Parse);
  });

  it("prefers the timeline's matching tweet over a direct result without an id", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse({
        data: {
          tweetResult: { result: {} },
          threaded_conversation_with_injections_v2: {
            instructions: [
              {
                entries: [
                  {
                    entryId: "tweet-908",
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            rest_id: "908",
                            legacy: {
                              full_text: "wanted",
                              created_at: "Mon Jan 01 00:00:00 +0000 2024",
                            },
                            core: {
                              user_results: { result: { legacy: { screen_name: "u", name: "U" } } },
                            },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("908");
    expect(result.tweet?.text).toBe("wanted");
  });

  it("ignores a direct tweetResult naming another tweet", async () => {
    const other = {
      rest_id: "998",
      legacy: { full_text: "other", created_at: "Mon Jan 01 00:00:00 +0000 2024" },
      core: { user_results: { result: { legacy: { screen_name: "u", name: "U" } } } },
    };
    mockFetch.mockResolvedValue(
      graphqlResponse({
        data: {
          tweetResult: { result: other },
          threaded_conversation_with_injections_v2: {
            instructions: [
              {
                entries: [
                  {
                    entryId: "tweet-907",
                    content: {
                      itemContent: {
                        tweet_results: {
                          result: {
                            ...other,
                            rest_id: "907",
                            legacy: { ...other.legacy, full_text: "wanted" },
                          },
                        },
                      },
                    },
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("907");
    expect(result.tweet?.id).toBe("907");
    expect(result.tweet?.text).toBe("wanted");
  });

  it("never returns another tweet from the requested tweet's slot", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        conversation([
          {
            entryId: "tweet-905",
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    rest_id: "999",
                    legacy: { full_text: "other", created_at: "Mon Jan 01 00:00:00 +0000 2024" },
                    core: { user_results: { result: { legacy: { screen_name: "u", name: "U" } } } },
                  },
                },
              },
            },
          },
        ]),
      ),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("905");
    expect(result.success).toBe(false);
    expect(result.failure?.kind).toBe(ReadFailureKind.Parse);
  });

  it("reads a code-less 403 as auth even when its body is a GraphQL error", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse({ errors: [{ message: "Query: Unspecified" }] }, { status: 403 }),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("909");
    expect(result.failure).toMatchObject({ kind: ReadFailureKind.Auth, status: 403 });
  });

  it("reads a 401 as auth", async () => {
    mockFetch.mockResolvedValue(graphqlResponse({}, { status: 401, body: "" }));
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("902");
    expect(result.failure).toMatchObject({ kind: ReadFailureKind.Auth, status: 401 });
  });

  it("reads GraphQL errors with no data by their codes", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse({ errors: [{ message: "Rate limit exceeded", code: 88 }] }),
    );
    const result = await new TwitterClient({ cookies: validCookies }).getTweet("903");
    expect(result.failure?.kind).toBe(ReadFailureKind.RateLimited);
  });
});
