import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  asFetch,
  asGraphqlResponse,
  expectDefined,
  privateClient,
  validCookies,
} from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("TwitterClient following/followers", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  const makeUserResult = (id: string, username: string, name = username) => ({
    __typename: "User",
    rest_id: id,
    is_blue_verified: true,
    legacy: {
      screen_name: username,
      name,
      description: `bio-${id}`,
      followers_count: 10,
      friends_count: 5,
      profile_image_url_https: `https://example.com/${id}.jpg`,
      created_at: "2024-01-01T00:00:00Z",
    },
  });

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });

  it("fetches following users and filters invalid entries", async () => {
    mockFetch.mockResolvedValueOnce(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [
                      {
                        type: "TimelineAddEntries",
                        entries: [
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: makeUserResult("1", "alpha", "Alpha"),
                                },
                              },
                            },
                          },
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: { __typename: "User", rest_id: "2" },
                                },
                              },
                            },
                          },
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: { __typename: "TimelineUser" },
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
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowingQueryIds = async () => ["test"];

    const result = await client.getFollowing("123", 2);

    expect(result.success).toBe(true);
    expect(result.users?.length).toBe(1);
    expect(result.users?.[0]?.username).toBe("alpha");
    expect(result.users?.[0]?.followersCount).toBe(10);
    expect(result.users?.[0]?.followingCount).toBe(5);
    expect(result.users?.[0]?.isBlueVerified).toBe(true);
    expect(result.users?.[0]?.profileImageUrl).toBe("https://example.com/1.jpg");
    expect(result.users?.[0]?.createdAt).toBe("2024-01-01T00:00:00Z");
    const [url] = expectDefined(mockFetch.mock.calls[0]);
    expect(String(url)).toContain("/Following?");
  });

  it("fetches followers and unwraps visibility results", async () => {
    mockFetch.mockResolvedValueOnce(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: {
                                    __typename: "UserWithVisibilityResults",
                                    user: makeUserResult("9", "vis", "Visible"),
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
          },
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowersQueryIds = async () => ["test"];

    const result = await client.getFollowers("123", 1);

    expect(result.success).toBe(true);
    expect(result.users?.[0]?.username).toBe("vis");
    const [url] = expectDefined(mockFetch.mock.calls[0]);
    expect(String(url)).toContain("/Followers?");
  });

  it("refreshes query IDs after 404s", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "nope" })
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              user: {
                result: {
                  timeline: {
                    timeline: {
                      instructions: [
                        {
                          entries: [
                            {
                              content: {
                                itemContent: {
                                  user_results: {
                                    result: makeUserResult("1", "alpha", "Alpha"),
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
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowingQueryIds = async () => ["test"];
    let refreshed = false;
    clientPrivate.refreshQueryIds = async () => {
      refreshed = true;
    };

    const result = await client.getFollowing("123", 1);

    expect(refreshed).toBe(true);
    expect(result.success).toBe(true);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("falls back to REST following list after repeated 404s", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "nope" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "still nope" })
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            users: [
              {
                id_str: "1",
                screen_name: "alpha",
                name: "Alpha",
                description: "bio-1",
                followers_count: 10,
                friends_count: 5,
                verified: true,
                profile_image_url_https: "https://example.com/1.jpg",
                created_at: "2024-01-01T00:00:00Z",
              },
            ],
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowingQueryIds = async () => ["test"];

    const result = await client.getFollowing("123", 1);

    expect(result.success).toBe(true);
    expect(result.users?.[0]?.username).toBe("alpha");
    expect(mockFetch).toHaveBeenCalledTimes(3);

    const urls = mockFetch.mock.calls.map((call) => String(call[0]));
    expect(urls[0]).toContain("/Following?");
    expect(urls[1]).toContain("/Following?");
    expect(urls[2]).toContain("/friends/list.json?");
  });

  it("falls back to REST followers list after repeated 404s", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "nope" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "still nope" })
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            users: [
              {
                id_str: "1",
                screen_name: "alpha",
                name: "Alpha",
                description: "bio-1",
                followers_count: 10,
                friends_count: 5,
                verified: true,
                profile_image_url_https: "https://example.com/1.jpg",
                created_at: "2024-01-01T00:00:00Z",
              },
            ],
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowersQueryIds = async () => ["test"];

    const result = await client.getFollowers("123", 1);

    expect(result.success).toBe(true);
    expect(result.users?.[0]?.username).toBe("alpha");
    expect(mockFetch).toHaveBeenCalledTimes(3);

    const urls = mockFetch.mock.calls.map((call) => String(call[0]));
    expect(urls[0]).toContain("/Followers?");
    expect(urls[1]).toContain("/Followers?");
    expect(urls[2]).toContain("/followers/list.json?");
  });

  it("passes cursor parameter to followers API and returns nextCursor", async () => {
    mockFetch.mockResolvedValueOnce(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: makeUserResult("9", "beta", "Beta"),
                                },
                              },
                            },
                          },
                          {
                            content: {
                              cursorType: "Bottom",
                              value: "followers-next-cursor",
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
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowersQueryIds = async () => ["test"];

    const result = await client.getFollowers("456", 50, "my-cursor");

    expect(result.success).toBe(true);
    expect(result.users?.[0]?.username).toBe("beta");
    expect(result.nextCursor).toBe("followers-next-cursor");

    const [url] = expectDefined(mockFetch.mock.calls[0]);
    const parsedVars = JSON.parse(new URL(url as string).searchParams.get("variables") as string);
    expect(parsedVars.cursor).toBe("my-cursor");
  });

  it("returns undefined nextCursor when no cursor in followers response", async () => {
    mockFetch.mockResolvedValueOnce(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            user: {
              result: {
                timeline: {
                  timeline: {
                    instructions: [
                      {
                        entries: [
                          {
                            content: {
                              itemContent: {
                                user_results: {
                                  result: makeUserResult("1", "only", "Only"),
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
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const clientPrivate = privateClient(client);
    clientPrivate.getFollowersQueryIds = async () => ["test"];

    const result = await client.getFollowers("123", 20);

    expect(result.success).toBe(true);
    expect(result.nextCursor).toBeUndefined();
  });
});
