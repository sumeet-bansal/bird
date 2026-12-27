import { describe, expect, it } from "bun:test";
import {
  betterTombstone,
  type EntityState,
  mergeStates,
  newestResponse,
  type ResponseStamp,
  sightingState,
  type TombstoneState,
  TWEET_STRENGTHS,
} from "../src/lib/store/merge.js";
import { Route, TombstoneKind, type TweetFields } from "../src/lib/store/records.js";

/** Response name → when it arrived and what it asked for. */
const STAMPS: Record<string, ResponseStamp> = {
  "a-early": { at: "2026-12-20T10:00:00.000Z" },
  "b-middle": { at: "2026-12-21T10:00:00.000Z" },
  "c-late": { at: "2026-12-22T10:00:00.000Z" },
  "d-same-time-1": { at: "2026-12-23T10:00:00.000Z" },
  "d-same-time-2": { at: "2026-12-23T10:00:00.000Z" },
  "e-asked-old": { at: "2026-12-19T10:00:00.000Z", subject: "101" },
  "f-nested-new": { at: "2026-12-24T10:00:00.000Z", subject: "999" },
};

const stampOf = (response: string): ResponseStamp => {
  const stamp = STAMPS[response];
  if (!stamp) {
    throw new Error(`no stamp for ${response}`);
  }
  return stamp;
};

const context = { id: "101", stampOf, strengths: TWEET_STRENGTHS };

function body(text: string, long: "whole" | "cut" | "short" = "short"): TweetFields["body"] {
  return { text, links: [], isNote: long !== "short", truncated: long === "cut" };
}

function seen(route: Route, response: string, fields: TweetFields): EntityState<TweetFields> {
  return sightingState(route, fields, response, stampOf(response).at);
}

function values(state: EntityState<TweetFields>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(state.fields).map(([field, register]) => [field, register.value]),
  );
}

/** Every order of `items`. */
function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) {
    return [[...items]];
  }
  return items.flatMap((item, index) =>
    permutations([...items.slice(0, index), ...items.slice(index + 1)]).map((rest) => [
      item,
      ...rest,
    ]),
  );
}

function mergeAll(states: readonly EntityState<TweetFields>[]): EntityState<TweetFields> {
  return states.slice(1).reduce((merged, state) => mergeStates(merged, state, context), states[0]!);
}

describe("mergeStates", () => {
  it("takes each field from the newest response that carries it", () => {
    const merged = mergeAll([
      seen(Route.LoggedIn, "a-early", {
        body: body("first"),
        likes: 1,
        articleBody: "whole article",
      }),
      seen(Route.LoggedIn, "c-late", { body: body("edited"), likes: 9 }),
      seen(Route.LoggedIn, "b-middle", { likes: 5, lang: "en" }),
    ]);

    expect(values(merged)).toEqual({
      body: body("edited"),
      likes: 9,
      lang: "en",
      articleBody: "whole article",
    });
    expect(merged.fields.articleBody?.response).toBe("a-early");
    expect(merged.fields.lang?.response).toBe("b-middle");
    expect(newestResponse(merged.fields, stampOf)).toBe("c-late");
    expect(merged.firstSeenAt).toBe("2026-12-20T10:00:00.000Z");
    expect(merged.lastSeenAt).toBe("2026-12-22T10:00:00.000Z");
  });

  it("lets an embed answer supply nothing once a logged-in response shows the tweet", () => {
    const merged = mergeAll([
      seen(Route.LoggedIn, "a-early", { body: body("logged in"), likes: 1 }),
      seen(Route.Embed, "f-nested-new", { body: body("embed"), likes: 50, videoViews: 7 }),
    ]);

    expect(merged.route).toBe(Route.LoggedIn);
    expect(values(merged)).toEqual({ body: body("logged in"), likes: 1 });
    // Still seen at the embed answer's time: seeing is apart from which route supplies content.
    expect(merged.lastSeenAt).toBe("2026-12-24T10:00:00.000Z");
  });

  it("keeps a long post's whole text over a newer cut or short copy", () => {
    const merged = mergeAll([
      seen(Route.LoggedIn, "a-early", { body: body("the whole long post", "whole") }),
      seen(Route.LoggedIn, "c-late", { body: body("the whole lo", "short"), likes: 3 }),
    ]);

    expect(merged.fields.body?.value).toEqual(body("the whole long post", "whole"));
    expect(merged.fields.likes?.value).toBe(3);
  });

  it("takes the newer of two whole texts", () => {
    const merged = mergeAll([
      seen(Route.LoggedIn, "a-early", { body: body("whole, before the edit", "whole") }),
      seen(Route.LoggedIn, "b-middle", { body: body("whole, after the edit", "whole") }),
    ]);

    expect(merged.fields.body?.value.text).toBe("whole, after the edit");
  });

  it("ranks the embed answer asked for the tweet over a newer answer that nests it", () => {
    const merged = mergeAll([
      seen(Route.Embed, "f-nested-new", { body: body("nested copy"), likes: 2, lang: "en" }),
      seen(Route.Embed, "e-asked-old", { body: body("asked copy"), likes: 8 }),
    ]);

    expect(merged.route).toBe(Route.Embed);
    expect(values(merged)).toEqual({ body: body("asked copy"), likes: 8, lang: "en" });
  });

  it("breaks equal fetch times by response name", () => {
    const merged = mergeAll([
      seen(Route.LoggedIn, "d-same-time-2", { likes: 2 }),
      seen(Route.LoggedIn, "d-same-time-1", { likes: 1 }),
    ]);

    expect(merged.fields.likes).toEqual({ value: 2, response: "d-same-time-2" });
  });

  it("gives one result for every order and grouping of the same sightings", () => {
    const sightings = [
      seen(Route.LoggedIn, "a-early", { body: body("whole", "whole"), likes: 1, articleBody: "x" }),
      seen(Route.LoggedIn, "c-late", { body: body("short"), likes: 9, quotedId: "102" }),
      seen(Route.Embed, "e-asked-old", { body: body("cut", "cut"), likes: 70 }),
      seen(Route.Embed, "f-nested-new", { body: body("cut", "cut"), videoViews: 4 }),
      seen(Route.LoggedIn, "d-same-time-1", { likes: 11 }),
      seen(Route.LoggedIn, "d-same-time-2", { likes: 12, lang: "en" }),
    ];
    const expected = mergeAll(sightings);

    for (const order of permutations(sightings)) {
      expect(mergeAll(order)).toEqual(expected);
      // The same sightings joined as two halves, as an update joins a batch to stored rows.
      expect(mergeStates(mergeAll(order.slice(0, 3)), mergeAll(order.slice(3)), context)).toEqual(
        expected,
      );
    }
    expect(mergeStates(expected, expected, context)).toEqual(expected);
  });
});

describe("betterTombstone", () => {
  const tombstone = (response: string, reason?: string): TombstoneState => ({
    kind: TombstoneKind.Tombstone,
    route: Route.LoggedIn,
    response,
    ...(reason === undefined ? {} : { reason }),
  });

  it.each([
    {
      name: "a stated reason over a newer tombstone without one",
      a: tombstone("a-early", "invented reason"),
      b: tombstone("c-late"),
      wins: "a-early",
    },
    {
      name: "the newer of two stated reasons",
      a: tombstone("a-early", "invented reason"),
      b: tombstone("c-late", "another invented reason"),
      wins: "c-late",
    },
    {
      name: "the later name at equal times",
      a: tombstone("d-same-time-1"),
      b: tombstone("d-same-time-2"),
      wins: "d-same-time-2",
    },
  ])("prefers $name", ({ a, b, wins }) => {
    expect(betterTombstone(a, b, stampOf).response).toBe(wins);
    expect(betterTombstone(b, a, stampOf).response).toBe(wins);
  });
});
