import { describe, expect, it, spyOn } from "bun:test";
import type { ArchivedRecord } from "../src/lib/store/archive-files.js";
import { EmbedOutcome } from "../src/lib/store/embed-answer.js";
import { Route, TombstoneKind, type TombstoneSighting } from "../src/lib/store/records.js";
import {
  factsOfResponse,
  FollowList,
  ResponseKind,
  ResponseProblem,
  responseKindOf,
} from "../src/lib/store/response-facts.js";
import {
  type Archived,
  bookmarksPage,
  detailPage,
  embedAnswer,
  embedTweet,
  followersPage,
  followingPage,
  likesPage,
  moduleEntry,
  tombstoneResult,
  tweetEntry,
  tweetResult,
  wrapped,
} from "./store-fixtures.js";

const AT = "2026-12-20T10:00:00.000Z";

function recordOf(archived: Archived): ArchivedRecord {
  return {
    archivedAt: archived.at,
    url: new URL(archived.url),
    status: archived.status ?? 200,
    body: typeof archived.body === "string" ? archived.body : JSON.stringify(archived.body),
  };
}

function factsOf(archived: Archived) {
  const facts = factsOfResponse(recordOf(archived));
  if (!facts) {
    throw new Error("expected an indexed response");
  }
  return facts;
}

function fieldsOf(archived: Archived, id: string) {
  const sighting = factsOf(archived).sightings.tweets.find((tweet) => tweet.id === id);
  if (!sighting) {
    throw new Error(`no sighting of ${id}`);
  }
  return sighting.fields;
}

describe("responseKindOf", () => {
  it.each([
    ["https://x.com/i/api/graphql/q/Likes?variables=%7B%7D", ResponseKind.Likes],
    ["https://x.com/i/api/graphql/q/Bookmarks", ResponseKind.Bookmarks],
    ["https://x.com/i/api/graphql/q/TweetDetail", ResponseKind.TweetDetail],
    ["https://x.com/i/api/graphql/q/Following", ResponseKind.Following],
    ["https://x.com/i/api/graphql/q/Followers", ResponseKind.Followers],
    ["https://x.com/i/api/1.1/friends/list.json?count=100", ResponseKind.Following],
    ["https://x.com/i/api/1.1/followers/list.json", ResponseKind.Followers],
    ["https://cdn.syndication.twimg.com/tweet-result?id=101", ResponseKind.Embed],
    ["https://x.com/i/api/graphql/q/SearchTimeline", undefined],
    ["https://x.com/i/api/graphql/q/HomeTimeline", undefined],
    ["https://x.com/i/api/1.1/lists/list.json", undefined],
    ["https://cdn.syndication.twimg.com/timeline-profile", undefined],
  ])("%s", (url, kind) => {
    expect(responseKindOf(new URL(url))).toBe(kind);
  });
});

describe("a timeline's sightings", () => {
  it("shows each tweet with the tweets it quotes and reposts, and every author", () => {
    const facts = factsOf(
      bookmarksPage(AT, [
        tweetEntry(
          "101",
          tweetResult({
            id: "101",
            author: { id: "9001" },
            quoted: tweetResult({ id: "102", author: { id: "9002" } }),
          }),
        ),
        tweetEntry(
          "103",
          tweetResult({
            id: "103",
            author: { id: "9001" },
            reposted: tweetResult({ id: "104", author: { id: "9003" } }),
          }),
        ),
      ]),
    );

    expect(facts.kind).toBe(ResponseKind.Bookmarks);
    expect(facts.sightings.tweets.map((tweet) => tweet.id)).toEqual(["101", "102", "103", "104"]);
    expect(facts.sightings.users.map((user) => user.id)).toEqual(["9001", "9002", "9001", "9003"]);
    expect(facts.sightings.tweets[0]?.fields.quotedId).toBe("102");
    expect(facts.sightings.tweets[2]?.fields.retweetedId).toBe("104");
  });

  it("reads the tweet a visibility wrapper holds, though it has no type name", () => {
    const page = likesPage(AT, [
      tweetEntry(
        "101",
        wrapped(tweetResult({ id: "101", quoted: wrapped(tweetResult({ id: "102" })) })),
      ),
    ]);

    expect(factsOf(page).sightings.tweets.map((tweet) => tweet.id)).toEqual(["101", "102"]);
    expect(fieldsOf(page, "101").quotedId).toBe("102");
  });

  it("names a quoted tweet by the id beside it when Twitter leaves the tweet out", () => {
    const page = likesPage(AT, [tweetEntry("101", tweetResult({ id: "101", quotedId: "102" }))]);

    expect(fieldsOf(page, "101").quotedId).toBe("102");
    expect(factsOf(page).sightings.tweets).toHaveLength(1);
  });

  it("names a reposted tweet by the id beside it when Twitter withholds the tweet", () => {
    const page = likesPage(AT, [
      tweetEntry(
        "101",
        tweetResult({
          id: "101",
          legacy: { retweeted_status_id_str: "102", retweeted_status_result: {} },
        }),
      ),
    ]);

    expect(fieldsOf(page, "101").retweetedId).toBe("102");
    expect(factsOf(page).sightings.tweets).toHaveLength(1);
  });

  it("reads tweets added to a conversation module after the first page", () => {
    const page = detailPage(AT, "101", [], {
      instructions: [
        {
          type: "TimelineAddToModule",
          moduleEntryId: "conversationthread-1",
          moduleItems: [
            {
              entryId: "conversationthread-1-tweet-105",
              item: {
                itemContent: {
                  itemType: "TimelineTweet",
                  tweet_results: { result: tweetResult({ id: "105", replyTo: "101" }) },
                },
              },
            },
          ],
        },
      ],
    });

    expect(factsOf(page).sightings.tweets.map((tweet) => tweet.id)).toEqual(["105"]);
  });

  it("carries the fields the index adds to the mapping: links, card, counts, reply and repost ids", () => {
    const page = likesPage(AT, [
      tweetEntry(
        "101",
        tweetResult({
          id: "101",
          text: "read this https://t.co/invented1 https://t.co/inventedmedia",
          replyTo: "100",
          legacy: {
            in_reply_to_user_id_str: "9009",
            entities: {
              urls: [
                {
                  url: "https://t.co/invented1",
                  expanded_url: "https://example.com/an/invented/page",
                  display_url: "example.com/an/invented…",
                },
              ],
              media: [{ url: "https://t.co/inventedmedia" }],
            },
          },
          extra: {
            card: {
              legacy: {
                name: "summary_large_image",
                url: "https://t.co/invented1",
                binding_values: [
                  { key: "title", value: { string_value: "An invented page" } },
                  { key: "description", value: { string_value: "Invented description" } },
                  { key: "domain", value: { string_value: "example.com" } },
                  {
                    key: "thumbnail_image_original",
                    value: { image_value: { url: "https://pbs.example/card/1.jpg" } },
                  },
                ],
              },
            },
          },
        }),
      ),
    ]);

    expect(fieldsOf(page, "101")).toMatchObject({
      body: {
        text: "read this https://example.com/an/invented/page",
        links: [
          {
            url: "https://t.co/invented1",
            expandedUrl: "https://example.com/an/invented/page",
            displayUrl: "example.com/an/invented…",
          },
        ],
        isNote: false,
        truncated: false,
      },
      card: {
        name: "summary_large_image",
        title: "An invented page",
        description: "Invented description",
        domain: "example.com",
        url: "https://t.co/invented1",
        imageUrl: "https://pbs.example/card/1.jpg",
      },
      inReplyToId: "100",
      inReplyToUserId: "9009",
      conversationId: "100",
      likes: 1,
      reposts: 2,
      replies: 3,
      quotes: 4,
      bookmarks: 5,
      views: 100,
    });
  });

  it("takes a long post's text and links from its note", () => {
    const page = likesPage(AT, [
      tweetEntry(
        "101",
        tweetResult({
          id: "101",
          text: "the start…",
          extra: {
            note_tweet: {
              note_tweet_results: {
                result: {
                  text: "the start and the rest https://t.co/invented2",
                  entity_set: {
                    urls: [
                      {
                        url: "https://t.co/invented2",
                        expanded_url: "https://example.com/late-link",
                        display_url: "example.com/late-link",
                      },
                    ],
                  },
                },
              },
            },
          },
        }),
      ),
    ]);

    expect(fieldsOf(page, "101").body).toMatchObject({
      text: "the start and the rest https://example.com/late-link",
      isNote: true,
      truncated: false,
    });
  });

  it("leaves out what a response does not carry, so an older value can stand", () => {
    const bare = { __typename: "Tweet", rest_id: "101", legacy: { full_text: "bare" } };

    expect(fieldsOf(likesPage(AT, [tweetEntry("101", bare)]), "101")).toEqual({
      body: { text: "bare", links: [], isNote: false, truncated: false },
      media: [],
    });
  });
});

describe("tombstones", () => {
  it("come from a withheld slot, a withheld module item and a withheld quoted tweet", () => {
    const facts = factsOf(
      detailPage(AT, "101", [
        tweetEntry("100", tombstoneResult("This invented post was deleted")),
        tweetEntry(
          "101",
          tweetResult({
            id: "101",
            replyTo: "100",
            quotedId: "102",
            quoted: tombstoneResult("This invented post is from a suspended account"),
          }),
        ),
        moduleEntry("1", [
          { id: "103", result: { __typename: "TweetUnavailable", reason: "Suspended" } },
        ]),
      ]),
    );

    expect(facts.sightings.tombstones).toEqual([
      {
        tweetId: "102",
        kind: TombstoneKind.Tombstone,
        reason: "This invented post is from a suspended account",
      },
      { tweetId: "100", kind: TombstoneKind.Tombstone, reason: "This invented post was deleted" },
      { tweetId: "103", kind: TombstoneKind.Unavailable, reason: "Suspended" },
    ]);
    expect(facts.conversationOf).toBe("101");
  });

  it("are not read from a response that also carries a rate-limit error", () => {
    const facts = factsOf(
      detailPage(
        AT,
        "101",
        [
          tweetEntry("100", tombstoneResult("This invented post was deleted")),
          tweetEntry("101", tweetResult({ id: "101" })),
        ],
        { errors: [{ message: "Rate limit exceeded.", code: 88 }] },
      ),
    );

    expect(facts.sightings.tombstones).toEqual([]);
    expect(facts.sightings.tweets.map((tweet) => tweet.id)).toEqual(["101"]);
  });

  it("include a focal tweet whose own slot is empty and which is named nowhere else", () => {
    const facts = factsOf(detailPage(AT, "101", [tweetEntry("101", undefined)]));

    expect(facts.sightings.tombstones).toEqual([{ tweetId: "101", kind: TombstoneKind.Missing }]);
    // The conversation still came back as the tweet's own.
    expect(facts.conversationOf).toBe("101");
    expect(facts.subject).toBe("101");
  });

  it("stand in a conversation that still counts as the withheld tweet's own", () => {
    const withheld = [
      tweetEntry("100", tweetResult({ id: "100" })),
      tweetEntry("101", tombstoneResult("This invented post was deleted")),
    ];

    expect(factsOf(detailPage(AT, "101", withheld)).conversationOf).toBe("101");
    // A rate-limit error beside the data may be what emptied the entry.
    expect(
      factsOf(
        detailPage(AT, "101", withheld, {
          errors: [{ message: "Rate limit exceeded.", code: 88 }],
        }),
      ).conversationOf,
    ).toBeUndefined();
  });

  it("do not include a focal tweet that a response simply does not show", () => {
    const facts = factsOf(detailPage(AT, "101", [tweetEntry("105", tweetResult({ id: "105" }))]));

    expect(facts.sightings.tombstones).toEqual([]);
    expect(facts.conversationOf).toBeUndefined();
  });
});

describe("responses that yield nothing", () => {
  it("an error status carries no data, whatever its body", () => {
    const facts = factsOf(
      detailPage(AT, "101", [tweetEntry("101", tweetResult({ id: "101" }))], { status: 429 }),
    );

    expect(facts).toEqual({
      kind: ResponseKind.TweetDetail,
      route: Route.LoggedIn,
      subject: "101",
      sightings: { tweets: [], users: [], tombstones: [] },
    });
  });

  it("a body that is not JSON, or not the operation's shape, is a problem", () => {
    const warn = spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(factsOf({ ...likesPage(AT, []), body: "<html>" }).problem).toBe(
        ResponseProblem.NotJson,
      );
      expect(factsOf({ ...likesPage(AT, []), body: { data: { user: 7 } } }).problem).toBe(
        ResponseProblem.Shape,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("a request the index does not read gives undefined", () => {
    expect(
      factsOfResponse(
        recordOf({ at: AT, url: "https://x.com/i/api/graphql/q/SearchTimeline", body: {} }),
      ),
    ).toBeUndefined();
  });
});

describe("follow-list pages", () => {
  it("list the web API's users in order, with the viewer's follow state", () => {
    const facts = factsOf(
      followingPage(AT, [
        { id: "9002", following: true, followedBy: false },
        { id: "9001", following: true, followedBy: true },
      ]),
    );

    expect(facts.followPage).toEqual({ list: FollowList.Following, userIds: ["9002", "9001"] });
    expect(facts.sightings.users[1]).toEqual({
      id: "9001",
      fields: {
        screenName: "user9001",
        name: "User 9001",
        description: "invented bio 9001",
        avatarUrl: "https://pbs.example/avatar/9001.jpg",
        verified: false,
        following: true,
        followedBy: true,
        followers: 10,
      },
    });
  });

  it("list a v1.1 page's users by their string ids", () => {
    const facts = factsOf(followersPage(AT, [{ id: "9003" }, { id: "9004", bio: "" }]));

    expect(facts.kind).toBe(ResponseKind.Followers);
    expect(facts.followPage).toEqual({ list: FollowList.Followers, userIds: ["9003", "9004"] });
    expect(facts.sightings.users[1]?.fields).toEqual({
      screenName: "user9004",
      name: "User 9004",
      description: "",
    });
  });
});

describe("embed answers", () => {
  it("show the asked tweet, its parent, and the tweets each quotes", () => {
    const facts = factsOf(
      embedAnswer(
        AT,
        "101",
        embedTweet({
          id: "101",
          author: { id: "9001" },
          parent: embedTweet({
            id: "100",
            author: { id: "9002" },
            quoted: embedTweet({ id: "98" }),
          }),
          quoted: embedTweet({ id: "99", longPost: true }),
        }),
      ),
    );

    expect(facts).toMatchObject({
      kind: ResponseKind.Embed,
      route: Route.Embed,
      subject: "101",
      embedOutcome: EmbedOutcome.Tweet,
    });
    expect(facts.sightings.tweets.map((tweet) => tweet.id)).toEqual(["101", "100", "99", "98"]);
    expect(
      fieldsOf(embedAnswer(AT, "101", embedTweet({ id: "101", longPost: true })), "101").body,
    ).toMatchObject({ isNote: true, truncated: true });
    const asked = facts.sightings.tweets[0]?.fields;
    expect(asked).toMatchObject({
      authorId: "9001",
      inReplyToId: "100",
      quotedId: "99",
      replies: 3,
    });
    // No login, so no follow state and no bio.
    expect(facts.sightings.users[0]?.fields).toEqual({
      screenName: "user9001",
      name: "User 9001",
      avatarUrl: "https://pbs.example/avatar/9001.jpg",
      verified: false,
    });
  });

  interface AnswerCase {
    name: string;
    answer: Archived;
    outcome: EmbedOutcome | undefined;
    tombstones: TombstoneSighting[];
  }

  it.each<AnswerCase>([
    {
      name: "a 404 says the tweet does not exist",
      answer: embedAnswer(AT, "101", "", { status: 404 }),
      outcome: EmbedOutcome.NotFound,
      tombstones: [{ tweetId: "101", kind: TombstoneKind.NotFound }],
    },
    {
      name: "a tombstone says why Twitter withholds it",
      answer: embedAnswer(AT, "101", {
        __typename: "TweetTombstone",
        tombstone: { text: { text: "Invented embed reason" } },
      }),
      outcome: EmbedOutcome.Tombstone,
      tombstones: [
        { tweetId: "101", kind: TombstoneKind.Tombstone, reason: "Invented embed reason" },
      ],
    },
    {
      name: "a refusal settles nothing",
      answer: embedAnswer(AT, "101", "Forbidden", { status: 403 }),
      outcome: undefined,
      tombstones: [],
    },
    {
      name: "an answer about another tweet settles nothing",
      answer: embedAnswer(AT, "101", embedTweet({ id: "555" })),
      outcome: undefined,
      tombstones: [],
    },
    {
      name: "a byte-order mark before the body is skipped",
      answer: embedAnswer(
        AT,
        "101",
        `\uFEFF${JSON.stringify({ __typename: "TweetTombstone", tombstone: {} })}`,
      ),
      outcome: EmbedOutcome.Tombstone,
      tombstones: [{ tweetId: "101", kind: TombstoneKind.Tombstone }],
    },
  ])("$name", ({ answer, outcome, tombstones }) => {
    const facts = factsOf(answer);

    expect(facts.embedOutcome).toBe(outcome);
    expect(facts.sightings.tombstones).toEqual(tombstones);
  });
});
