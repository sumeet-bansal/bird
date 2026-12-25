import { afterEach, describe, expect, it, vi } from "bun:test";
import { z } from "zod";
import { decodeValue } from "../src/lib/decode.js";
import { TimelineInstructionSchema } from "../src/lib/graphql-schemas.js";
import {
  parseTweetsFromInstructions,
  parseUsersFromInstructions,
} from "../src/lib/timeline-instructions.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { validCookies } from "./twitter-client-fixtures.js";

/**
 * GraphQL nulls a field whose resolver failed, so every response schema accepts `null` wherever
 * it accepts an absent field, and the code reads the two alike. Each test reads one body with
 * read-path fields set to `null`, then the same body with those fields removed, and expects the
 * same result.
 */

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

/** `value` with every object key whose value is `null` removed; array elements are kept. */
function withoutNulls(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(withoutNulls);
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([, nested]) => nested !== null)
        .map(([key, nested]) => [key, withoutNulls(nested)]),
    );
  }
  return value;
}

/** Serves `bodies` to successive requests, repeating the last, and runs `call` on a fresh client. */
async function readWith<T>(
  bodies: readonly unknown[],
  call: (client: TwitterClient) => Promise<T>,
): Promise<T> {
  const fetchDouble = vi.fn();
  for (const body of bodies) {
    fetchDouble.mockImplementationOnce(async () => Response.json(body));
  }
  fetchDouble.mockImplementation(async () => Response.json(bodies.at(-1)));
  global.fetch = Object.assign(fetchDouble, { preconnect: originalFetch.preconnect });
  const client = new TwitterClient({ cookies: validCookies });
  vi.spyOn(client, "getCurrentUser").mockResolvedValue({
    success: true,
    user: { id: "1", username: "me", name: "Me" },
  });
  return call(client);
}

/** Reads `bodies` as they are and with their null fields removed; both reads must agree. */
async function expectNullReadsAsAbsent<T>(
  bodies: readonly unknown[],
  call: (client: TwitterClient) => Promise<T>,
): Promise<T> {
  const withNulls = await readWith(bodies, call);
  const absent = await readWith(bodies.map(withoutNulls), call);
  expect(withNulls).toStrictEqual(absent);
  return withNulls;
}

/** A tweet node with many of its read-path fields set to `null`. */
const nullishTweet = (id: string) => ({
  __typename: "Tweet",
  rest_id: id,
  legacy: {
    full_text: `tweet ${id}`,
    created_at: null,
    reply_count: null,
    retweet_count: null,
    favorite_count: 2,
    conversation_id_str: null,
    in_reply_to_status_id_str: null,
    entities: null,
    extended_entities: {
      media: [
        {
          type: "photo",
          media_url_https: "https://pbs.example.invalid/a.jpg",
          sizes: { large: { w: null, h: 300 }, small: null },
          video_info: null,
        },
      ],
    },
  },
  core: {
    user_results: {
      result: {
        rest_id: null,
        legacy: { screen_name: "invented_author", name: null },
        core: { name: "Invented Author" },
      },
    },
  },
  note_tweet: null,
  article: null,
  tweet: null,
  quoted_status_result: null,
});

const tweetEntry = (id: string) => ({
  entryId: `tweet-${id}`,
  sortIndex: null,
  content: {
    entryType: null,
    itemContent: { tweet_results: { result: nullishTweet(id) } },
    item: null,
    items: null,
  },
});

describe("null reads as absent", () => {
  it("in the shared node schemas", () => {
    const instructions = [
      { type: null, entries: null, entry: null },
      {
        type: "TimelineAddEntries",
        entries: [
          tweetEntry("10"),
          {
            entryId: "user-1",
            content: {
              itemContent: {
                user_results: {
                  result: {
                    __typename: "User",
                    rest_id: "21",
                    is_blue_verified: null,
                    legacy: {
                      screen_name: "invented_user",
                      name: null,
                      description: null,
                      followers_count: null,
                      friends_count: 4,
                      profile_image_url_https: null,
                      created_at: null,
                    },
                    core: null,
                    avatar: { image_url: "https://pbs.example.invalid/u.jpg" },
                  },
                },
              },
            },
          },
        ],
      },
    ];
    const InstructionsSchema = z.array(TimelineInstructionSchema);
    const withNulls = decodeValue(instructions, InstructionsSchema, "instructions");
    const absent = decodeValue(withoutNulls(instructions), InstructionsSchema, "instructions");
    expect(parseTweetsFromInstructions(withNulls, 1)).toStrictEqual(
      parseTweetsFromInstructions(absent, 1),
    );
    expect(parseTweetsFromInstructions(withNulls, 1).map((tweet) => tweet.id)).toEqual(["10"]);
    const users = parseUsersFromInstructions(withNulls);
    expect(users).toStrictEqual(parseUsersFromInstructions(absent));
    expect(users.map((user) => user.id)).toEqual(["21"]);
  });

  it("in the tweet timeline schemas (Likes)", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [{ entries: null }, { entries: [tweetEntry("11")] }],
                  },
                },
              },
            },
          },
        },
      ],
      (client) => client.getLikes(1),
    );
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["11"]);
  });

  it("in the users schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            user: {
              result: {
                __typename: "User",
                rest_id: "31",
                is_blue_verified: null,
                legacy: {
                  screen_name: "invented_prof",
                  name: "Invented Profile",
                  description: null,
                  followers_count: null,
                  friends_count: null,
                  statuses_count: 5,
                  location: null,
                  url: null,
                  entities: null,
                  profile_image_url_https: null,
                  created_at: null,
                },
                core: null,
                avatar: null,
                location: null,
              },
            },
          },
        },
      ],
      (client) => client.getUserProfile("invented_prof"),
    );
    expect(result.success && result.user?.id).toBe("31");
  });

  it("in the mutation schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [{ media_id_string: "999", media_id: null }, {}, { processing_info: null }],
      (client) => client.uploadMedia({ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }),
    );
    expect(result).toEqual({ success: true, mediaId: "999" });

    const withoutStringId = await expectNullReadsAsAbsent([{ media_id: null }], (client) =>
      client.uploadMedia({ data: new Uint8Array([1, 2, 3]), mimeType: "image/png" }),
    );
    expect(withoutStringId).toEqual({
      success: false,
      error: "Media upload INIT did not return media_id",
    });
  });

  it("in the lists schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [
                      { entries: null },
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                list: {
                                  id_str: "41",
                                  name: "Invented list",
                                  description: null,
                                  member_count: null,
                                  subscriber_count: 3,
                                  mode: null,
                                  created_at: null,
                                  user_results: null,
                                },
                              },
                            },
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          },
        },
      ],
      (client) => client.getOwnedLists(),
    );
    expect(result.lists?.map((list) => list.id)).toEqual(["41"]);
  });

  it("in the search schema", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            search_by_raw_query: {
              search_timeline: {
                timeline: { instructions: [{ entries: [tweetEntry("51")] }, { entries: null }] },
              },
            },
          },
        },
      ],
      (client) => client.search("invented query", 1),
    );
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["51"]);
  });

  it("in the tweet-detail schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            tweetResult: { result: nullishTweet("61") },
            threaded_conversation_with_injections_v2: { instructions: null },
          },
        },
      ],
      (client) => client.getTweet("61"),
    );
    expect(result.success && result.tweet?.id).toBe("61");
  });

  it("in the DM schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          inbox_initial_state: {
            conversations: {
              "111-222": {
                conversation_id: "111-222",
                type: null,
                sort_timestamp: "1700000000000",
                sort_event_id: "900",
                last_read_event_id: "800",
                max_entry_id: null,
                participants: [{ user_id: "222" }, { user_id: null }],
              },
            },
            users: { "222": { id_str: "222", screen_name: null, name: "Invented Name" } },
            entries: [
              {
                message: {
                  id: "m1",
                  time: "1700000000000",
                  conversation_id: "111-222",
                  message_data: {
                    id: null,
                    sender_id: "222",
                    text: "hello",
                    time: null,
                    attachment: null,
                  },
                },
              },
            ],
          },
        },
      ],
      (client) => client.getDmInbox(),
    );
    expect(result.success && result.conversations?.[0]?.lastMessageText).toBe("hello");
  });

  it("in the news schemas", async () => {
    const result = await expectNullReadsAsAbsent(
      [
        {
          errors: null,
          data: {
            timeline: {
              timeline: {
                instructions: [
                  { entries: null },
                  {
                    entries: [
                      {
                        entryId: null,
                        content: {
                          itemContent: {
                            name: "Invented headline",
                            title: null,
                            description: null,
                            is_ai_trend: null,
                            trend_url: { url: null },
                            social_context: { text: "Trending · 3h ago" },
                            trend_metadata: {
                              url: null,
                              meta_description: null,
                              domain_context: null,
                            },
                          },
                          items: null,
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        },
      ],
      (client) => client.getNews(1),
    );
    expect(result.success && result.items?.map((item) => item.headline)).toEqual([
      "Invented headline",
    ]);
  });
});
