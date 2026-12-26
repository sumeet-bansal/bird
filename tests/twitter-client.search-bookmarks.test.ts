import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  asFetch,
  asGraphqlResponse,
  expectDefined,
  expectFailure,
  graphqlResponse,
  privateClient,
  validCookies,
} from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("TwitterClient search", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });

  it("retries on 404 and posts search payload", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: false,
        status: 404,
        text: async () => "",
      })
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                tweet_results: {
                                  result: {
                                    rest_id: "1",
                                    legacy: {
                                      full_text: "found",
                                      created_at: "2024-01-01T00:00:00Z",
                                      reply_count: 0,
                                      retweet_count: 0,
                                      favorite_count: 0,
                                      conversation_id_str: "1",
                                    },
                                    core: {
                                      user_results: {
                                        result: { legacy: { screen_name: "root", name: "Root" } },
                                      },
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
              },
            },
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("needle", 1);

    expect(result.success).toBe(true);
    expect(result.tweets?.[0]?.id).toBe("1");
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const [url, options] = expectDefined(mockFetch.mock.calls[1]);
    expect(options.method).toBe("POST");
    const body = JSON.parse(options.body);
    expect(body.features).toBeDefined();
    expect(body.queryId).toBeDefined();
    const urlVars = new URL(url as string).searchParams.get("variables");
    expect(urlVars).toBeTruthy();
    const parsed = JSON.parse(urlVars as string) as { rawQuery?: string };
    expect(parsed.rawQuery).toBe("needle");
  });

  it("refreshes query IDs when all search endpoints 404", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "" })
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [],
                  },
                },
              },
            },
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("hello", 5);

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it("returns an unknown error when no query IDs are available", async () => {
    const client = new TwitterClient({ cookies: validCookies });
    privateClient(client).getSearchTimelineQueryIds = async () => [];

    const result = await client.search("hello", 5);

    expectFailure(result);
    expect(result.error).toContain("Unknown error fetching search results");
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("paginates search results using the bottom cursor", async () => {
    const makeSearchEntry = (id: string, text: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id: id,
              legacy: {
                full_text: text,
                created_at: "2024-01-01T00:00:00Z",
                reply_count: 0,
                retweet_count: 0,
                favorite_count: 0,
                conversation_id_str: id,
              },
              core: {
                user_results: {
                  result: { legacy: { screen_name: "root", name: "Root" } },
                },
              },
            },
          },
        },
      },
    });

    const makeResponse = (ids: string[], cursor?: string) => ({
      data: {
        search_by_raw_query: {
          search_timeline: {
            timeline: {
              instructions: [
                {
                  entries: [
                    ...ids.map((id) => makeSearchEntry(id, `tweet-${id}`)),
                    ...(cursor ? [{ content: { cursorType: "Bottom", value: cursor } }] : []),
                  ],
                },
              ],
            },
          },
        },
      },
    });

    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => makeResponse(["1", "2"], "cursor-1"),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => makeResponse(["2", "3"]),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("needle", 3);

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1", "2", "3"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const firstVars = JSON.parse(
      new URL(mockFetch.mock.calls[0]?.[0] as string).searchParams.get("variables") as string,
    ) as { cursor?: string };
    const secondVars = JSON.parse(
      new URL(mockFetch.mock.calls[1]?.[0] as string).searchParams.get("variables") as string,
    ) as { cursor?: string };

    expect(firstVars.cursor).toBeUndefined();
    expect(secondVars.cursor).toBe("cursor-1");
  });

  it("stops paginating when the cursor repeats", async () => {
    const makeSearchEntry = (id: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id: id,
              legacy: {
                full_text: `tweet-${id}`,
                created_at: "2024-01-01T00:00:00Z",
                reply_count: 0,
                retweet_count: 0,
                favorite_count: 0,
                conversation_id_str: id,
              },
              core: {
                user_results: {
                  result: { legacy: { screen_name: "root", name: "Root" } },
                },
              },
            },
          },
        },
      },
    });

    const makeResponse = (ids: string[], cursor: string) => ({
      data: {
        search_by_raw_query: {
          search_timeline: {
            timeline: {
              instructions: [
                {
                  entries: [
                    ...ids.map((id) => makeSearchEntry(id)),
                    { content: { cursorType: "Bottom", value: cursor } },
                  ],
                },
              ],
            },
          },
        },
      },
    });

    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => makeResponse(["1", "2"], "same-cursor"),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => makeResponse(["3"], "same-cursor"),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("needle", 4);

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1", "2", "3"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("stops paginating when the next page is empty", async () => {
    const makeSearchEntry = (id: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id: id,
              legacy: {
                full_text: `tweet-${id}`,
                created_at: "2024-01-01T00:00:00Z",
                reply_count: 0,
                retweet_count: 0,
                favorite_count: 0,
                conversation_id_str: id,
              },
              core: {
                user_results: {
                  result: { legacy: { screen_name: "root", name: "Root" } },
                },
              },
            },
          },
        },
      },
    });

    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          makeSearchEntry("1"),
                          { content: { cursorType: "Bottom", value: "cursor-1" } },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          }),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [{ content: { cursorType: "Bottom", value: "cursor-2" } }],
                      },
                    ],
                  },
                },
              },
            },
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("needle", 3);

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("respects maxPages when fetching all search results", async () => {
    const makeSearchEntry = (id: string, text: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id: id,
              legacy: {
                full_text: text,
                created_at: "2024-01-01T00:00:00Z",
                reply_count: 0,
                retweet_count: 0,
                favorite_count: 0,
                conversation_id_str: id,
              },
              core: {
                user_results: {
                  result: { legacy: { screen_name: "root", name: "Root" } },
                },
              },
            },
          },
        },
      },
    });

    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          makeSearchEntry("1", "page 1"),
                          { content: { cursorType: "Bottom", value: "cursor-1" } },
                        ],
                      },
                    ],
                  },
                },
              },
            },
          }),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              search_by_raw_query: {
                search_timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [makeSearchEntry("2", "page 2")],
                      },
                    ],
                  },
                },
              },
            },
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllSearchResults("query", { maxPages: 1 });

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1"]);
    expect(result.nextCursor).toBe("cursor-1");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not return a stale cursor when search pagination ends", async () => {
    const makeSearchEntry = (id: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              rest_id: id,
              legacy: {
                full_text: `tweet-${id}`,
                created_at: "2024-01-01T00:00:00Z",
                reply_count: 0,
                retweet_count: 0,
                favorite_count: 0,
                conversation_id_str: id,
              },
              core: {
                user_results: {
                  result: { legacy: { screen_name: "root", name: "Root" } },
                },
              },
            },
          },
        },
      },
    });

    mockFetch.mockResolvedValueOnce(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            search_by_raw_query: {
              search_timeline: {
                timeline: {
                  instructions: [
                    {
                      entries: [makeSearchEntry("1")],
                    },
                  ],
                },
              },
            },
          },
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllSearchResults("query", { cursor: "old-cursor" });

    expect(result.success).toBe(true);
    expect(result.nextCursor).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const vars = JSON.parse(
      new URL(mockFetch.mock.calls[0]?.[0] as string).searchParams.get("variables") as string,
    );
    expect(vars.cursor).toBe("old-cursor");
  });

  it("tries the next query ID when a response fails its schema", async () => {
    mockFetch
      .mockResolvedValueOnce(
        graphqlResponse({
          data: { search_by_raw_query: { search_timeline: { timeline: { instructions: "x" } } } },
        }),
      )
      .mockResolvedValueOnce(
        graphqlResponse({
          data: { search_by_raw_query: { search_timeline: { timeline: { instructions: [] } } } },
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("query", 5);

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    const queryIdOf = (call: number) =>
      new URL(String(mockFetch.mock.calls[call]?.[0])).pathname.split("/").at(-2);
    expect(queryIdOf(1)).not.toBe(queryIdOf(0));
  });

  it("reports GraphQL errors beside a null search result", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse({ data: { search_by_raw_query: null }, errors: [{ message: "boom" }] }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("query", 5);

    expectFailure(result);
    expect(result.error).toBe("boom");
  });

  it("refreshes query IDs when a rejected search reports a validation failure", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        {
          errors: [
            { message: "bad", path: null, extensions: { code: "GRAPHQL_VALIDATION_FAILED" } },
          ],
        },
        { status: 400 },
      ),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("query", 5);

    expectFailure(result);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("refreshes query IDs when a rejected search reports a missing rawQuery", async () => {
    mockFetch.mockResolvedValue(
      graphqlResponse(
        { errors: [{ message: "Variable rawQuery must be defined", path: ["rawQuery"] }] },
        { status: 422 },
      ),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("query", 5);

    expectFailure(result);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not refresh query IDs for an unrelated rejected search", async () => {
    const unrelatedErrors = [
      { message: "Over capacity", path: ["other"] },
      { message: "Over capacity", path: ["rawQuery"] },
      { message: "Variable rawQuery must be defined", path: ["other"] },
      { extensions: { code: "BAD_USER_INPUT" } },
    ];
    for (const error of unrelatedErrors) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(graphqlResponse({ errors: [error] }, { status: 400 }));

      const client = new TwitterClient({ cookies: validCookies });
      const result = await client.search("query", 5);

      expectFailure(result);
      expect(mockFetch).toHaveBeenCalledTimes(1);
    }
  });

  it("refreshes query IDs when a malformed error or field sits beside a refresh signal", async () => {
    const errorLists = [
      [null, { extensions: null }, { extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }],
      [{ path: "rawQuery", extensions: { code: "GRAPHQL_VALIDATION_FAILED" } }],
      [{ extensions: {}, path: ["rawQuery"], message: "Variable rawQuery must be defined" }],
      [{ path: "rawQuery", message: "Variable rawQuery must be defined" }],
    ];
    for (const errors of errorLists) {
      mockFetch.mockReset();
      mockFetch.mockResolvedValue(graphqlResponse({ errors }, { status: 400 }));

      const client = new TwitterClient({ cookies: validCookies });
      const result = await client.search("query", 5);

      expectFailure(result);
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }
  });

  it("fails with the decode error when every response fails its schema", async () => {
    mockFetch.mockResolvedValue(graphqlResponse({ errors: "x" }));

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.search("query", 5);

    expectFailure(result);
    expect(result.error).toBe(
      "SearchTimeline: response did not match schema (errors: invalid_type (expected array))",
    );
  });
});

describe("TwitterClient bookmarks", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(async (...args: never[]) => asGraphqlResponse(await mockFetch(...args)));
  });

  it("fetches bookmarks and parses tweet results", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          bookmark_timeline_v2: {
            timeline: {
              instructions: [
                {
                  entries: [
                    {
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "1",
                              legacy: {
                                full_text: "saved",
                                created_at: "2024-01-01T00:00:00Z",
                                reply_count: 0,
                                retweet_count: 0,
                                favorite_count: 0,
                                conversation_id_str: "1",
                              },
                              core: {
                                user_results: {
                                  result: {
                                    rest_id: "u1",
                                    legacy: { screen_name: "root", name: "Root" },
                                  },
                                },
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
        },
      }),
    });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getBookmarks(2);

    expect(result.success).toBe(true);
    expect(result.tweets?.[0]?.id).toBe("1");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, options] = expectDefined(mockFetch.mock.calls[0]);
    expect(options.method).toBe("GET");
    expect(String(url)).toContain("/Bookmarks?");
    const parsedVars = JSON.parse(new URL(url as string).searchParams.get("variables") as string);
    expect(parsedVars.count).toBe(2);
    const parsedFeatures = JSON.parse(
      new URL(url as string).searchParams.get("features") as string,
    );
    expect(parsedFeatures.graphql_timeline_v2_bookmark_timeline).toBe(true);
  });

  it("decodes each bookmark's save time on the bookmarks and folder timelines", async () => {
    const saved = "2026-11-02T10:00:00.000Z";
    const sortIndex = ((BigInt(Date.parse(saved)) << 20n) + 7n).toString();
    const instructions = [
      {
        entries: [
          {
            entryId: "tweet-1",
            sortIndex,
            content: {
              itemContent: {
                tweet_results: {
                  result: {
                    rest_id: "1",
                    legacy: { full_text: "saved", conversation_id_str: "1" },
                    core: {
                      user_results: {
                        result: { rest_id: "u1", legacy: { screen_name: "a", name: "A" } },
                      },
                    },
                  },
                },
              },
            },
          },
        ],
      },
    ];
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ data: { bookmark_timeline_v2: { timeline: { instructions } } } }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: { bookmark_collection_timeline: { timeline: { instructions } } },
        }),
      });

    const client = new TwitterClient({ cookies: validCookies });
    const bookmarks = await client.getBookmarks(1);
    const folder = await client.getBookmarkFolderTimeline("123", 1);

    expect(bookmarks.tweets?.[0]?.bookmarkedAt).toBe(saved);
    expect(folder.tweets?.[0]?.bookmarkedAt).toBe(saved);
  });

  it("paginates bookmarks when fetching all", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "1",
                                legacy: {
                                  full_text: "saved page 1",
                                  created_at: "2024-01-01T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "1",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u1",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          cursorType: "Bottom",
                          value: "cursor-1",
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "2",
                                legacy: {
                                  full_text: "saved page 2",
                                  created_at: "2024-01-02T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "2",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u2",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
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
          },
        }),
      });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllBookmarks();

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1", "2"]);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const secondVars = JSON.parse(
      new URL(mockFetch.mock.calls[1]?.[0] as string).searchParams.get("variables") as string,
    );
    expect(secondVars.cursor).toBe("cursor-1");
  });

  it("respects maxPages when fetching all", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "1",
                                legacy: {
                                  full_text: "saved page 1",
                                  created_at: "2024-01-01T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "1",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u1",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          cursorType: "Bottom",
                          value: "cursor-1",
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "2",
                                legacy: {
                                  full_text: "saved page 2",
                                  created_at: "2024-01-02T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "2",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u2",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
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
          },
        }),
      });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllBookmarks({ maxPages: 1 });

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1"]);
    expect(result.nextCursor).toBe("cursor-1");
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("does not return a stale cursor when pagination ends", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          bookmark_timeline_v2: {
            timeline: {
              instructions: [
                {
                  entries: [
                    {
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "1",
                              legacy: {
                                full_text: "saved page 1",
                                created_at: "2024-01-01T00:00:00Z",
                                reply_count: 0,
                                retweet_count: 0,
                                favorite_count: 0,
                                conversation_id_str: "1",
                              },
                              core: {
                                user_results: {
                                  result: {
                                    rest_id: "u1",
                                    legacy: { screen_name: "root", name: "Root" },
                                  },
                                },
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
        },
      }),
    });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllBookmarks({ cursor: "cursor-1" });

    expect(result.success).toBe(true);
    expect(result.nextCursor).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const vars = JSON.parse(
      new URL(mockFetch.mock.calls[0]?.[0] as string).searchParams.get("variables") as string,
    );
    expect(vars.cursor).toBe("cursor-1");
  });

  it("stops paginating when a page only returns duplicates", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "1",
                                legacy: {
                                  full_text: "saved page 1",
                                  created_at: "2024-01-01T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "1",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u1",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          cursorType: "Bottom",
                          value: "cursor-1",
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_timeline_v2: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "1",
                                legacy: {
                                  full_text: "saved page 2 duplicate",
                                  created_at: "2024-01-02T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "1",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u1",
                                      legacy: { screen_name: "root", name: "Root" },
                                    },
                                  },
                                },
                              },
                            },
                          },
                        },
                      },
                      {
                        content: {
                          cursorType: "Bottom",
                          value: "cursor-2",
                        },
                      },
                    ],
                  },
                ],
              },
            },
          },
        }),
      });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllBookmarks();

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1"]);
    expect(result.nextCursor).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("treats graphql errors as non-fatal when instructions are present", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        errors: [{ message: "Query: Unspecified" }],
        data: {
          bookmark_timeline_v2: {
            timeline: {
              instructions: [
                {
                  entries: [
                    {
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "1",
                              legacy: {
                                full_text: "saved with warning",
                                created_at: "2024-01-01T00:00:00Z",
                                reply_count: 0,
                                retweet_count: 0,
                                favorite_count: 0,
                                conversation_id_str: "1",
                              },
                              core: {
                                user_results: {
                                  result: {
                                    rest_id: "u1",
                                    legacy: { screen_name: "root", name: "Root" },
                                  },
                                },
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
        },
      }),
    });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getAllBookmarks({ maxPages: 1 });

    expect(result.success).toBe(true);
    expect(result.tweets?.map((tweet) => tweet.id)).toEqual(["1"]);
  });
});

describe("TwitterClient bookmark folders", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(async (...args: never[]) => asGraphqlResponse(await mockFetch(...args)));
  });

  it("fetches bookmark folder timeline and parses tweet results", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => ({
        data: {
          bookmark_collection_timeline: {
            timeline: {
              instructions: [
                {
                  entries: [
                    {
                      content: {
                        itemContent: {
                          tweet_results: {
                            result: {
                              rest_id: "9",
                              legacy: {
                                full_text: "saved in folder",
                                created_at: "2024-01-01T00:00:00Z",
                                reply_count: 0,
                                retweet_count: 0,
                                favorite_count: 0,
                                conversation_id_str: "9",
                              },
                              core: {
                                user_results: {
                                  result: {
                                    rest_id: "u9",
                                    legacy: { screen_name: "folder", name: "Folder" },
                                  },
                                },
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
        },
      }),
    });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getBookmarkFolderTimeline("123", 2);

    expect(result.success).toBe(true);
    expect(result.tweets?.[0]?.id).toBe("9");
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const [url, options] = expectDefined(mockFetch.mock.calls[0]);
    expect(options.method).toBe("GET");
    expect(String(url)).toContain("/BookmarkFolderTimeline?");
    const parsedVars = JSON.parse(new URL(url as string).searchParams.get("variables") as string);
    expect(parsedVars.bookmark_collection_id).toBe("123");
    expect(parsedVars.count).toBe(2);
    const parsedFeatures = JSON.parse(
      new URL(url as string).searchParams.get("features") as string,
    );
    expect(parsedFeatures.graphql_timeline_v2_bookmark_timeline).toBe(true);
  });

  it("retries without count when API rejects the count variable", async () => {
    mockFetch
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          errors: [{ message: 'Variable "$count" is not defined by operation' }],
        }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            bookmark_collection_timeline: {
              timeline: {
                instructions: [
                  {
                    entries: [
                      {
                        content: {
                          itemContent: {
                            tweet_results: {
                              result: {
                                rest_id: "9",
                                legacy: {
                                  full_text: "saved in folder",
                                  created_at: "2024-01-01T00:00:00Z",
                                  reply_count: 0,
                                  retweet_count: 0,
                                  favorite_count: 0,
                                  conversation_id_str: "9",
                                },
                                core: {
                                  user_results: {
                                    result: {
                                      rest_id: "u9",
                                      legacy: { screen_name: "folder", name: "Folder" },
                                    },
                                  },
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
          },
        }),
      });

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getBookmarkFolderQueryIds = async () => ["test"];

    const result = await client.getBookmarkFolderTimeline("123", 2);

    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);

    const firstVars = JSON.parse(
      new URL(mockFetch.mock.calls[0]?.[0] as string).searchParams.get("variables") as string,
    );
    const secondVars = JSON.parse(
      new URL(mockFetch.mock.calls[1]?.[0] as string).searchParams.get("variables") as string,
    );

    expect(firstVars.count).toBe(2);
    expect(secondVars.count).toBeUndefined();
  });
});
