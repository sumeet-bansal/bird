import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { storePaths } from "../src/lib/store/location.js";
import {
  ContextNeed,
  type ContextRequest,
  ContextRoute,
  isParked,
  planSave,
} from "../src/lib/sync/context.js";
import {
  classifyEmbedAnswer,
  EMBED_DAILY_ALLOWANCE,
  EmbedAnswer,
  embedRequestUrl,
  HttpEmbedClient,
} from "../src/lib/sync/embed.js";
import { EmbedRoute } from "../src/lib/sync/embed-route.js";
import { TweetContent, type TweetFacts } from "../src/lib/store/index-facts.js";
import { readState, SyncStateStore } from "../src/lib/sync/state.js";
import { FakeClock, FakeEmbed, NO_FACTS, tempStore, tid } from "./sync-fixtures.js";

const tweetBody = (id: string): string =>
  JSON.stringify({ __typename: "Tweet", id_str: id, text: "invented text" });

describe("an embed answer", () => {
  it.each([
    ["the tweet asked for", 200, tweetBody(tid(1)), EmbedAnswer.Tweet],
    ["the tweet behind a byte-order mark", 200, `\uFEFF${tweetBody(tid(1))}`, EmbedAnswer.Tweet],
    ["a tombstone", 200, JSON.stringify({ __typename: "TweetTombstone" }), EmbedAnswer.Tombstone],
    ["not found", 404, "", EmbedAnswer.NotFound],
    ["another tweet", 200, tweetBody(tid(2)), EmbedAnswer.Unclear],
    ["an empty object", 200, "{}", EmbedAnswer.Unclear],
    ["a body that isn't JSON", 200, "<html>", EmbedAnswer.Unclear],
    ["a rate limit", 429, "", EmbedAnswer.Refusal],
    ["a forbidden answer", 403, "", EmbedAnswer.Refusal],
    ["a redirect", 302, "", EmbedAnswer.Refusal],
    ["a server error", 500, "", EmbedAnswer.Refusal],
  ])("%s", (_name, status, body, expected) => {
    expect(classifyEmbedAnswer(status, body, tid(1))).toBe(expected);
  });
});

describe("an embed request", () => {
  it("is derived from the tweet id alone and is the same every time", () => {
    const url = new URL(embedRequestUrl(tid(1)));
    expect(url.origin + url.pathname).toBe("https://cdn.syndication.twimg.com/tweet-result");
    expect(url.searchParams.get("id")).toBe(tid(1));
    expect(url.searchParams.get("token")).toMatch(/^[a-z1-9]+$/);
    expect(embedRequestUrl(tid(1))).toBe(url.toString());
    expect(() => embedRequestUrl("https://x.com/a/status/1")).toThrow();
  });

  it("carries no cookie, no authorization and no credentials", async () => {
    const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
    const send = Object.assign(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
        calls.push({ url: input instanceof Request ? input.url : input.toString(), init });
        return new Response(tweetBody(tid(1)));
      },
      { preconnect: (): void => undefined },
    );
    const result = await new HttpEmbedClient(send).fetchTweet(tid(1));

    expect(result).toMatchObject({ answered: true, status: 200 });
    const [call] = calls;
    expect(Object.keys(new Headers(call?.init?.headers).toJSON())).toEqual(["origin"]);
    expect(call?.init?.credentials).toBe("omit");
    expect(call?.init?.redirect).toBe("manual");
  });

  it("reports a request that got no answer instead of throwing", async () => {
    const send = Object.assign(
      async (): Promise<Response> => {
        throw new Error("connection reset");
      },
      { preconnect: (): void => undefined },
    );
    expect(await new HttpEmbedClient(send).fetchTweet(tid(1))).toMatchObject({ answered: false });
  });
});

describe("the embed route of one run", () => {
  let root: string;
  let clock: FakeClock;
  let embed: FakeEmbed;
  let state: SyncStateStore;
  const route = (): EmbedRoute =>
    new EmbedRoute({
      client: embed,
      state,
      archive: storePaths(root).archive,
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
    });

  beforeEach(() => {
    root = tempStore();
    clock = new FakeClock();
    embed = new FakeEmbed();
    state = new SyncStateStore(storePaths(root).state, () => true);
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  it("asks for the known tweet first, then paces at two seconds", async () => {
    embed.tweet(tid(1));
    const run = route();
    const first = await run.ask(tid(1));
    await run.ask(tid(2));

    expect(embed.asked).toEqual(["20", tid(1), tid(2)]);
    expect(first?.answer).toBe(EmbedAnswer.Tweet);
    expect(first?.response).toContain("-tweet-result-");
    expect(clock.slept).toBe(4000);
    expect(run.requests).toBe(3);
  });

  it("takes a not-found as final only when the known tweet was served", async () => {
    expect((await route().ask(tid(1)))?.answer).toBe(EmbedAnswer.NotFound);

    embed.answers.set("20", { status: 404, body: "" });
    const blind = route();
    expect(await blind.ask(tid(1))).toBeUndefined();
    expect(blind.closed).toBe(true);
    expect(embed.asked.filter((id) => id === tid(1))).toHaveLength(1);
  });

  it("stops at the first refusal", async () => {
    embed.answers.set(tid(1), { status: 429, body: "" });
    const run = route();
    expect((await run.ask(tid(1)))?.answer).toBe(EmbedAnswer.Refusal);
    expect(run.closed).toBe(true);
    expect(await run.ask(tid(2))).toBeUndefined();
    expect(embed.asked).toEqual(["20", tid(1)]);
  });

  it("stops after three requests in a row with no answer", async () => {
    for (const n of [1, 2, 3, 4]) {
      embed.answers.set(tid(n), "silent");
    }
    const run = route();
    for (const n of [1, 2, 3, 4]) {
      await run.ask(tid(n));
    }
    expect(run.closed).toBe(true);
    expect(embed.asked).toEqual(["20", tid(1), tid(2), tid(3)]);
  });

  it("keeps its own daily allowance across runs", async () => {
    const hour = clock.now().toISOString().slice(0, 13);
    writeFileSync(
      storePaths(root).state,
      JSON.stringify({
        ...readState(storePaths(root).state),
        embedHours: { [hour]: EMBED_DAILY_ALLOWANCE },
      }),
    );
    state = new SyncStateStore(storePaths(root).state, () => true);
    const run = route();
    expect(await run.ask(tid(1))).toBeUndefined();
    expect(embed.asked).toEqual([]);
  });

  it("fails loudly when an answer can't be archived", async () => {
    writeFileSync(storePaths(root).archive, "a file where the archive belongs");
    await expect(route().ask(tid(1))).rejects.toThrow();
  });
});

describe("what a save's context still needs", () => {
  const stored: TweetFacts = {
    ...NO_FACTS,
    content: TweetContent.LoggedIn,
    conversationAt: "2026-02-01T00:00:00.000Z",
  };
  const NOW = new Date("2026-03-01T12:00:00.000Z");
  const plan = (facts: Record<string, Partial<TweetFacts>>): ContextRequest[] =>
    planSave(tid(1), (id) => (facts[id] ? { ...stored, ...facts[id] } : undefined), NOW);
  const embedFor = (n: number, need: ContextNeed): ContextRequest => ({
    route: ContextRoute.Embed,
    need,
    tweetId: tid(n),
  });
  const loggedIn = (n: number, need: ContextNeed): ContextRequest => ({
    route: ContextRoute.LoggedIn,
    need,
    tweetId: tid(n),
  });

  it.each([
    ["read in its first day, two days on", 23, 48, false, true],
    ["read in its first day, sooner than that", 23, 47, false, false],
    ["read a day after it was posted", 24, 480, false, false],
    ["read again two days after it was posted", 48, 480, false, false],
    ["read in its first day, and withheld since", 23, 48, true, false],
  ])("the conversation of a save %s: read again only when due", (...given) => {
    const [, readAfter, hoursOld, unavailable, due] = given;
    const publishedAt = NOW.getTime() - hoursOld * 60 * 60 * 1000;
    const conversationAt = new Date(publishedAt + readAfter * 60 * 60 * 1000).toISOString();
    const save = { publishedAt, conversationAt, unavailable, quotes: tid(2) };
    expect(plan({ [tid(1)]: save })).toEqual([
      ...(due ? [loggedIn(1, ContextNeed.LaterConversation)] : []),
      embedFor(2, ContextNeed.Quote),
    ]);
  });

  it.each<[string, Record<string, Partial<TweetFacts>>, ContextRequest[]]>([
    ["a save never seen: its conversation", {}, [loggedIn(1, ContextNeed.Conversation)]],
    [
      "a save known from a list page only: its conversation, alone",
      { [tid(1)]: { conversationAt: null, quotes: tid(2), inReplyTo: tid(3) } },
      [loggedIn(1, ContextNeed.Conversation)],
    ],
    ["a save with its conversation and nothing else to fetch", { [tid(1)]: {} }, []],
    [
      "a save Twitter withholds from the API: the embed endpoint may still serve it",
      { [tid(1)]: { content: TweetContent.None, conversationAt: null, unavailable: true } },
      [embedFor(1, ContextNeed.Tweet)],
    ],
    [
      "a withheld save the embed endpoint already answered for: nothing",
      {
        [tid(1)]: {
          content: TweetContent.None,
          conversationAt: null,
          unavailable: true,
          embedAnswered: true,
        },
      },
      [],
    ],
    [
      "a missing quoted tweet: by embed",
      { [tid(1)]: { quotes: tid(2) } },
      [embedFor(2, ContextNeed.Quote)],
    ],
    [
      "a stored quoted tweet without its conversation: logged in",
      { [tid(1)]: { quotes: tid(2) }, [tid(2)]: { conversationAt: null } },
      [loggedIn(2, ContextNeed.QuoteConversation)],
    ],
    [
      "a quoted long post cut short by the embed endpoint: its full text, logged in",
      {
        [tid(1)]: { quotes: tid(2) },
        [tid(2)]: { content: TweetContent.Embed, truncated: true, conversationAt: null },
      },
      [loggedIn(2, ContextNeed.FullText)],
    ],
    [
      "quotes three levels deep, and no deeper",
      {
        [tid(1)]: { quotes: tid(2) },
        [tid(2)]: { quotes: tid(3) },
        [tid(3)]: { quotes: tid(4), conversationAt: null },
        [tid(4)]: { quotes: tid(5) },
      },
      [],
    ],
    [
      "the third quoted tweet when it is the one missing",
      { [tid(1)]: { quotes: tid(2) }, [tid(2)]: { quotes: tid(3) }, [tid(3)]: { quotes: tid(4) } },
      [embedFor(4, ContextNeed.Quote)],
    ],
    [
      "a quote loop: ends cleanly",
      { [tid(1)]: { quotes: tid(2) }, [tid(2)]: { quotes: tid(1) } },
      [],
    ],
    [
      "a missing parent two replies up: by embed",
      { [tid(1)]: { inReplyTo: tid(2) }, [tid(2)]: { inReplyTo: tid(3) } },
      [embedFor(3, ContextNeed.Parent)],
    ],
    [
      "a parent the embed endpoint says is gone: nothing",
      {
        [tid(1)]: { inReplyTo: tid(2) },
        [tid(2)]: { content: TweetContent.None, embedAnswered: true },
      },
      [],
    ],
    [
      "a thread cut short: its next page",
      { [tid(1)]: { threadCursor: "invented-cursor" } },
      [{ ...loggedIn(1, ContextNeed.Thread), cursor: "invented-cursor" }],
    ],
  ])("%s", (_name, facts, expected) => {
    expect(plan(facts)).toEqual(expected);
  });

  it("parks a request after three failures and tries it again a week later", () => {
    const now = new Date("2026-03-10T00:00:00.000Z");
    expect(isParked(undefined, now)).toBe(false);
    expect(isParked({ count: 2, lastAt: "2026-03-09T00:00:00.000Z" }, now)).toBe(false);
    expect(isParked({ count: 3, lastAt: "2026-03-09T00:00:00.000Z" }, now)).toBe(true);
    expect(isParked({ count: 3, lastAt: "2026-03-02T00:00:00.000Z" }, now)).toBe(false);
  });
});
