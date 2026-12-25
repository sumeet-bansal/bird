import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
  parseUsersFromInstructions,
} from "../src/lib/timeline-instructions.js";

const tweetEntry = (id: string) => ({
  entryId: `tweet-${id}`,
  content: {
    itemContent: {
      tweet_results: {
        result: {
          rest_id: id,
          legacy: { full_text: `invented text ${id}` },
          core: {
            user_results: { result: { legacy: { screen_name: `user${id}`, name: `User ${id}` } } },
          },
        },
      },
    },
  },
});

const userEntry = (id: string) => ({
  entryId: `user-${id}`,
  content: {
    itemContent: {
      user_results: {
        result: { __typename: "User", rest_id: id, legacy: { screen_name: `user${id}` } },
      },
    },
  },
});

const malformedEntry = {
  entryId: "tweet-bad",
  content: {
    itemContent: { tweet_results: { result: { rest_id: "9", legacy: "invented-secret-value" } } },
  },
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("timeline entry fault isolation", () => {
  it("skips a malformed entry with one value-free warning and parses the rest", () => {
    const warn = spyOn(console, "error").mockImplementation(() => {});
    const instructions = [
      {
        type: "TimelineAddEntries",
        entries: [
          tweetEntry("1"),
          malformedEntry,
          null,
          userEntry("7"),
          tweetEntry("2"),
          {
            entryId: "cursor-bottom-0",
            content: { cursorType: "Bottom", value: "invented-cursor" },
          },
        ],
      },
    ];

    expect(parseTweetsFromInstructions(instructions, 1).map((tweet) => tweet.id)).toEqual([
      "1",
      "2",
    ]);
    expect(parseUsersFromInstructions(instructions).map((user) => user.id)).toEqual(["7"]);
    expect(extractCursorFromInstructions(instructions)).toBe("invented-cursor");

    // One warning per malformed entry, however many parsers read the page.
    expect(warn.mock.calls).toEqual([
      [
        "bird: skipped a malformed timeline entry (content.itemContent.tweet_results.result.legacy: invalid_type (expected object))",
      ],
      ["bird: skipped a malformed timeline entry ((root): invalid_type (expected object))"],
    ]);
  });

  it("keeps a tweet whose reply id is null", () => {
    const entry = tweetEntry("3");
    const instructions = [
      {
        entries: [
          {
            ...entry,
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    ...entry.content.itemContent.tweet_results.result,
                    legacy: { full_text: "invented text 3", in_reply_to_status_id_str: null },
                  },
                },
              },
            },
          },
        ],
      },
    ];
    const [tweet] = parseTweetsFromInstructions(instructions, 1);
    expect(tweet?.id).toBe("3");
    expect(tweet).not.toHaveProperty("inReplyToStatusId", null);
  });

  it("keeps the payload's own key order", () => {
    // Keys deliberately out of schema order.
    const result = {
      article: {
        article_results: {
          result: {
            sections: [{ items: [{ text: "invented section" }] }],
            content: { items: [{ text: "invented content" }] },
          },
        },
      },
      core: { user_results: { result: { legacy: { screen_name: "user4" } } } },
      legacy: { full_text: "invented text 4" },
      rest_id: "4",
    };
    const instructions = [
      { entries: [{ content: { itemContent: { tweet_results: { result } } } }] },
    ];
    const [tweet] = parseTweetsFromInstructions(instructions, { quoteDepth: 1, includeRaw: true });
    // Article text without content_state is collected field by field, in payload order.
    expect(tweet?.text).toBe("invented section\n\ninvented content");
    expect(Object.keys(tweet?._raw ?? {})).toEqual(["article", "core", "legacy", "rest_id"]);
  });
});
