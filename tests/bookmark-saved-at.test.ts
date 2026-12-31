import { describe, expect, it } from "bun:test";
import {
  carryBookmarkedAt,
  decodeBookmarkSortIndex,
  parseTweetsFromInstructions,
} from "../src/lib/timeline-instructions.js";
import type { TimelineInstruction } from "../src/lib/graphql-schemas.js";
import type { TweetData } from "../src/lib/twitter-client-types.js";

// A sort index whose high bits are `iso`'s epoch milliseconds, with arbitrary low bits.
const sortIndexAt = (iso: string, low = 12345n) =>
  ((BigInt(Date.parse(iso)) << 20n) + low).toString();

const tweetResult = (id: string, extra: Record<string, unknown> = {}) => ({
  rest_id: id,
  legacy: { full_text: `text ${id}`, created_at: "Mon Jan 01 00:00:00 +0000 2026" },
  core: { user_results: { result: { rest_id: "u1", legacy: { screen_name: "a", name: "A" } } } },
  ...extra,
});

const entry = (id: string, sortIndex?: string, extra: Record<string, unknown> = {}) => ({
  entryId: `tweet-${id}`,
  ...(sortIndex === undefined ? {} : { sortIndex }),
  content: { itemContent: { tweet_results: { result: tweetResult(id, extra) } } },
});

const page = (entries: unknown[]): TimelineInstruction[] => [{ entries }];

describe("decodeBookmarkSortIndex", () => {
  it("reads the save time from the high bits", () => {
    expect(decodeBookmarkSortIndex(sortIndexAt("2026-10-29T01:01:29.239Z"))).toBe(
      "2026-10-29T01:01:29.239Z",
    );
  });

  it("returns nothing for a missing or non-numeric index", () => {
    expect(decodeBookmarkSortIndex(undefined)).toBeUndefined();
    expect(decodeBookmarkSortIndex(null)).toBeUndefined();
    expect(decodeBookmarkSortIndex("not-a-number")).toBeUndefined();
    expect(decodeBookmarkSortIndex("")).toBeUndefined();
  });
});

describe("parseTweetsFromInstructions with includeBookmarkedAt", () => {
  const saved = "2026-11-02T10:00:00.000Z";

  it("stamps each bookmarked tweet but not its quoted tweet", () => {
    const tweets = parseTweetsFromInstructions(
      page([
        entry("1", sortIndexAt(saved), {
          quoted_status_result: { result: tweetResult("q") },
        }),
      ]),
      { quoteDepth: 1, includeBookmarkedAt: true },
    );
    expect(tweets[0]?.bookmarkedAt).toBe(saved);
    expect(tweets[0]?.quotedTweet?.id).toBe("q");
    expect(tweets[0]?.quotedTweet).not.toHaveProperty("bookmarkedAt");
  });

  it("stamps an entry whose single tweet sits under content.item", () => {
    const itemEntry = {
      entryId: "tweet-42",
      sortIndex: sortIndexAt(saved),
      content: { item: { itemContent: { tweet_results: { result: tweetResult("42") } } } },
    };
    const tweets = parseTweetsFromInstructions(page([itemEntry]), {
      quoteDepth: 1,
      includeBookmarkedAt: true,
    });
    expect(tweets.map((tweet) => [tweet.id, tweet.bookmarkedAt])).toEqual([["42", saved]]);
  });

  it("stamps a bookmarked tweet whose author limits replies", () => {
    const wrapped = {
      ...entry("43", sortIndexAt(saved)),
      content: {
        itemContent: {
          tweet_results: {
            result: { __typename: "TweetWithVisibilityResults", tweet: tweetResult("43") },
          },
        },
      },
    };
    const tweets = parseTweetsFromInstructions(page([wrapped]), {
      quoteDepth: 1,
      includeBookmarkedAt: true,
    });
    expect(tweets.map((tweet) => [tweet.id, tweet.bookmarkedAt])).toEqual([["43", saved]]);
  });

  it("never stamps tweets nested in a module entry", () => {
    const moduleEntry = {
      entryId: "conversation-1",
      sortIndex: sortIndexAt(saved),
      content: {
        items: [{ item: { itemContent: { tweet_results: { result: tweetResult("41") } } } }],
      },
    };
    const tweets = parseTweetsFromInstructions(page([moduleEntry]), {
      quoteDepth: 1,
      includeBookmarkedAt: true,
    });
    expect(tweets.map((tweet) => [tweet.id, tweet.bookmarkedAt])).toEqual([["41", undefined]]);
  });

  it("leaves every other timeline unstamped", () => {
    const tweets = parseTweetsFromInstructions(page([entry("1", sortIndexAt(saved))]), {
      quoteDepth: 0,
    });
    expect(tweets[0]).not.toHaveProperty("bookmarkedAt");
  });

  it("keeps a tweet's first position and the save time of a later dated copy", () => {
    const tweets = parseTweetsFromInstructions(
      page([
        entry("1", "not-a-number"),
        entry("2", sortIndexAt(saved)),
        entry("1", sortIndexAt(saved)),
      ]),
      { quoteDepth: 0, includeBookmarkedAt: true },
    );
    expect(tweets.map((tweet) => [tweet.id, tweet.bookmarkedAt])).toEqual([
      ["1", saved],
      ["2", saved],
    ]);
  });
});

describe("carryBookmarkedAt", () => {
  const author = { username: "a", name: "A" };
  it("gives undated copies the first dated copy's time and leaves other tweets alone", () => {
    const tweets: TweetData[] = [
      { id: "1", text: "x", author },
      { id: "2", text: "y", author },
      { id: "1", text: "x", author, bookmarkedAt: "2026-01-02T00:00:00.000Z" },
      { id: "1", text: "x", author, bookmarkedAt: "2026-01-03T00:00:00.000Z" },
    ];
    expect(carryBookmarkedAt(tweets).map((tweet) => tweet.bookmarkedAt)).toEqual([
      "2026-01-02T00:00:00.000Z",
      undefined,
      "2026-01-02T00:00:00.000Z",
      "2026-01-02T00:00:00.000Z",
    ]);
  });
});
