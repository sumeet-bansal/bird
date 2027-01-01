import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { countBy, range } from "es-toolkit";
import { z } from "zod";
import { runSync, SyncForm, type SyncReport } from "../src/commands/sync.js";
import { readHalt } from "../src/lib/halt.js";
import { operationOf } from "../src/lib/response-archive.js";
import { readLedgerWalks } from "../src/lib/store/ledger-read.js";
import { LedgerList, SaveStatus, WalkKind } from "../src/lib/store/ledger-schema.js";
import { storePaths } from "../src/lib/store/location.js";
import { LockedIndex, withIndexCopy } from "../src/lib/sync/index-port.js";
import { Ledger } from "../src/lib/sync/ledger.js";
import { FollowListName, WalkEnd } from "../src/lib/sync/lists.js";
import type { SyncStatus } from "../src/lib/sync/report.js";
import { DEFAULT_SYNC_SETTINGS, type SyncSettings } from "../src/lib/sync/run.js";
import { readState } from "../src/lib/sync/state.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  embedTweet,
  moduleEntry,
  moduleItems,
  rowsOf,
  tweetEntry,
  tweetResult,
} from "./store-fixtures.js";
import {
  bookmarkRank,
  FakeClock,
  FakeEmbed,
  FakeTwitter,
  noGrok,
  likesCursor,
  pageBody,
  pagesOf,
  requestCursor,
  tempStore,
  tid,
} from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

/**
 * `bird sync` whole: the real client, gate, ledger, archive and index, over a stand-in for
 * Twitter and one for the embed endpoint. Everything both serve is invented.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const AUTHOR = { id: "4300000000000000001" };
const OTHER = { id: "4300000000000000002" };

/** Bookmark 11 quotes 71, which quotes 72. Like 21 replies to 73. Like 22 starts a long thread. */
const BOOKMARKS = [tid(11), tid(12), tid(13), tid(14)];
const LIKES = [tid(21), tid(22), tid(23)];
const QUOTED = tid(71);
const QUOTED_TWICE = tid(72);
const PARENT = tid(73);
const THREAD = [tid(81), tid(82), tid(83)] as const;
const MORE = "invented-show-more";

const result = (id: string, more: Partial<Parameters<typeof tweetResult>[0]> = {}) =>
  tweetResult({ id, author: OTHER, ...more });

/** The tweet results Twitter serves, by id. */
const TWEETS = new Map([
  ...[...BOOKMARKS, ...LIKES].map((id) => [id, result(id)] as const),
  [tid(11), result(tid(11), { quotedId: QUOTED })],
  [tid(21), result(tid(21), { replyTo: PARENT })],
  [tid(22), result(tid(22), { author: AUTHOR })],
  [QUOTED, result(QUOTED, { quotedId: QUOTED_TWICE })],
]);

const DetailVariablesSchema = z.object({ focalTweetId: z.string(), cursor: z.string().optional() });

function detailRequest(url: URL): z.output<typeof DetailVariablesSchema> {
  return DetailVariablesSchema.parse(JSON.parse(url.searchParams.get("variables") ?? "{}"));
}

function detailBody(url: URL): string {
  const { focalTweetId, cursor } = detailRequest(url);
  const own = (id: string, replyTo: string) => ({
    id,
    result: result(id, { author: AUTHOR, replyTo }),
  });
  const thread = moduleEntry(THREAD[0], [own(THREAD[0], tid(22)), own(THREAD[1], THREAD[0])], MORE);
  const instructions =
    cursor === undefined
      ? [
          {
            type: "TimelineAddEntries",
            entries: [
              tweetEntry(focalTweetId, TWEETS.get(focalTweetId)),
              ...(focalTweetId === tid(22) ? [thread] : []),
            ],
          },
        ]
      : [
          {
            type: "TimelineAddToModule",
            moduleItems: moduleItems(THREAD[0], [own(THREAD[2], THREAD[1])]),
          },
        ];
  return JSON.stringify({ data: { threaded_conversation_with_injections_v2: { instructions } } });
}

/**
 * A save list as Twitter serves one: pages of two, then a page with no saves whose bottom cursor
 * is the one it was requested with.
 */
function savesPage(list: LedgerList, ids: readonly string[], url: URL): { body: string } {
  const cursors = ids.flatMap((_, index) => (index % 2 === 0 && index > 0 ? [index] : []));
  const cursorAt = (index: number): string =>
    list === LedgerList.Likes ? likesCursor(9000 - index) : `invented-bottom-${index}`;
  const asked = requestCursor(url);
  const end = ids.length + (ids.length % 2);
  const start =
    asked === null ? 0 : ([...cursors, end].find((at) => cursorAt(at) === asked) ?? end);
  const shown = ids.slice(start, start + 2);
  return {
    body: pageBody(list, {
      ids: shown,
      sortIndexes: shown.map((id) =>
        bookmarkRank("2026-01-01T00:00:00.000Z", 900 - Number(id.slice(-3))),
      ),
      bottom: shown.length === 0 ? (asked ?? "invented-bottom-0") : cursorAt(start + 2),
    }),
  };
}

describe("bird sync, end to end", () => {
  let root: string;
  let clock: FakeClock;
  let twitter: FakeTwitter;
  let embed: FakeEmbed;
  let bookmarks: string[];
  let likes: string[];
  let settings: SyncSettings;
  const roots: string[] = [];

  const serve = (): FakeTwitter =>
    new FakeTwitter()
      .account()
      .route((url) => {
        switch (url.pathname.split("/").at(-1) ?? "") {
          case "Bookmarks":
            return savesPage(LedgerList.Bookmarks, bookmarks, url);
          case "Likes":
            return savesPage(LedgerList.Likes, likes, url);
          case "TweetDetail":
            return { body: detailBody(url) };
          default:
            return undefined;
        }
      })
      .list(FollowListName.Following, pagesOf(FollowListName.Following, [tid(31), tid(32)]))
      .list(FollowListName.Followers, pagesOf(FollowListName.Followers, [tid(41)]));

  const run = async (
    form: SyncForm,
    store = root,
  ): Promise<{ exitCode: number; report?: SyncReport; status?: SyncStatus }> =>
    runSync(
      { form, root: store, settings },
      {
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0,
        stopRequested: () => false,
        embedClient: embed,
        grok: noGrok,
        index: (dir, holdsStore) => new LockedIndex(dir, clock.now, holdsStore),
        withIndexCopy,
        reader: async (gate) =>
          new TwitterClient({
            cookies: validCookies,
            fetch: twitter.fetch,
            autoRefreshQueryIds: false,
            gate,
          }),
      },
    );
  const sync = (store = root) => run(SyncForm.Run, store);

  /** The conversations asked for, as `<tweet>` or `<tweet> <cursor>`. */
  const conversationsAsked = (from = 0): string[] =>
    twitter.requests
      .slice(from)
      .filter((request) => request.operation === "TweetDetail")
      .map((request) => {
        const { focalTweetId, cursor } = detailRequest(request.url);
        return cursor === undefined ? focalTweetId : `${focalTweetId} ${cursor}`;
      });

  const EVERY_CONVERSATION = [...BOOKMARKS, ...LIKES, QUOTED, `${tid(22)} ${MORE}`].toSorted();
  const EVERY_TWEET = [...BOOKMARKS, ...LIKES, QUOTED, QUOTED_TWICE, PARENT, ...THREAD, "20"];
  const tweetsHeld = (store: string): unknown[] =>
    rowsOf(store, "SELECT id FROM tweets ORDER BY id").map((row) => row["id"]);
  const savesHeld = (store: string) => {
    const ledger = new Ledger(storePaths(store));
    return [LedgerList.Bookmarks, LedgerList.Likes].map((list) =>
      ledger.entries(list).map((entry) => [entry.tweetId, entry.status]),
    );
  };

  beforeEach(() => {
    root = tempStore();
    roots.push(root);
    clock = new FakeClock();
    bookmarks = [...BOOKMARKS];
    likes = [...LIKES];
    settings = { ...DEFAULT_SYNC_SETTINGS };
    twitter = serve();
    embed = new FakeEmbed();
    const answers = [
      embedTweet({ id: QUOTED, quoted: embedTweet({ id: QUOTED_TWICE }) }),
      embedTweet({ id: PARENT }),
    ];
    for (const [index, id] of [QUOTED, PARENT].entries()) {
      embed.answers.set(id, { status: 200, body: JSON.stringify(answers[index]) });
    }
    spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    expect(twitter.unexpected).toEqual([]);
    mock.restore();
    for (const store of roots.splice(0)) {
      rmSync(store, { recursive: true, force: true });
    }
  });

  it("fills an empty store in one run, each piece by its cheapest route", async () => {
    const first = await sync();

    expect(first).toMatchObject({
      exitCode: 0,
      report: { outcome: "complete", added: { likes: 3, bookmarks: 4 }, problemResponses: [] },
    });
    expect(conversationsAsked().toSorted()).toEqual(EVERY_CONVERSATION);
    // The known tweet opens the route; the quoted tweet's own answer brings what it quotes.
    expect(embed.asked.toSorted()).toEqual(["20", QUOTED, PARENT].toSorted());
    expect(tweetsHeld(root)).toEqual(EVERY_TWEET.toSorted());
    expect(
      rowsOf(
        root,
        "SELECT DISTINCT ancestors || ' ' || quotes || ' ' || detail AS state FROM context ORDER BY state",
      ).map((row) => row["state"]),
    ).toEqual([
      "complete not-applicable observed",
      "not-applicable complete observed",
      "not-applicable not-applicable observed",
    ]);
    expect(rowsOf(root, "SELECT * FROM follows")).toHaveLength(3);
    expect(readState(storePaths(root).state).requests).toHaveLength(twitter.requests.length);
    expect(first.report?.walks?.slice(0, 2).map((walk) => walk.ended)).toEqual([
      WalkEnd.ListEnd,
      WalkEnd.ListEnd,
    ]);
  });

  /** Serves the author's thread below `start`, two parts to a page, beside what `serve` does. */
  const serveThread = (start: string, thread: { parts: string[]; replies: string[] }): void => {
    const healthy = serve();
    likes = [start];
    bookmarks = [];
    twitter = new FakeTwitter().route((url) => {
      if (!url.pathname.endsWith("/TweetDetail")) {
        return healthy.answer(url);
      }
      const { parts, replies } = thread;
      const from = Number(detailRequest(url).cursor?.slice("part-".length) ?? 0);
      const items = parts.slice(from, from + 2).map((id, index) => ({
        id,
        result: result(id, { author: AUTHOR, replyTo: parts[from + index - 1] ?? start }),
      }));
      const id = parts[0] ?? "";
      const more = from + 2 < parts.length ? `part-${from + 2}` : undefined;
      const instructions =
        from > 0
          ? [{ type: "TimelineAddToModule", moduleItems: moduleItems(id, items, more) }]
          : [
              {
                type: "TimelineAddEntries",
                entries: [
                  tweetEntry(start, result(start, { author: AUTHOR })),
                  ...(items.length > 0 ? [moduleEntry(id, items, more)] : []),
                  ...replies.map((reply) =>
                    moduleEntry(reply, [{ id: reply, result: result(reply, { replyTo: start }) }]),
                  ),
                ],
              },
            ];
      return {
        body: JSON.stringify({
          data: { threaded_conversation_with_injections_v2: { instructions } },
        }),
      };
    });
  };

  it("follows a thread cut short to its end, three more pages a run", async () => {
    const start = tid(22);
    const parts = range(11).map((n) => tid(500 + n));
    serveThread(start, { parts, replies: [] });
    const askedByRun: string[][] = [];
    for (let day = 0; day < 3; day += 1) {
      const before = twitter.requests.length;
      expect((await sync()).exitCode).toBe(0);
      askedByRun.push(conversationsAsked(before));
      clock.advance(DAY_MS);
    }
    expect(askedByRun).toEqual([
      [start, `${start} part-2`, `${start} part-4`, `${start} part-6`],
      [`${start} part-8`, `${start} part-10`],
      [],
    ]);
    expect(tweetsHeld(root)).toEqual([start, ...parts].toSorted());
  });

  it("reads a new save's conversation once more two days on, and keeps what is gone by then", async () => {
    // Posted two hours before the first run; an id holds its time.
    const posted = clock.now().getTime() - 2 * 60 * 60 * 1000;
    const idAt = (n: number): string =>
      String(((BigInt(posted) - 1_288_834_974_657n) << 22n) + BigInt(n));
    const start = idAt(0);
    const later = range(1, 8).map(idAt);
    const gone = idAt(9);
    const thread = { parts: later.slice(0, 4), replies: [gone] };
    serveThread(start, thread);
    await sync();
    expect(conversationsAsked()).toEqual([start, `${start} part-2`]);

    thread.parts = later;
    thread.replies = [];
    const askedAt = async (hoursOld: number): Promise<string[]> => {
      clock.advance(posted + hoursOld * 60 * 60 * 1000 - clock.now().getTime());
      const before = twitter.requests.length;
      expect((await sync()).exitCode).toBe(0);
      return conversationsAsked(before);
    };
    expect(await askedAt(47)).toEqual([]);
    expect(await askedAt(49)).toEqual([
      start,
      `${start} part-2`,
      `${start} part-4`,
      `${start} part-6`,
    ]);
    expect(await askedAt(24 * 30)).toEqual([]);
    expect(tweetsHeld(root)).toEqual([start, ...later, gone].toSorted());
  });

  it("asks on the next run for nothing it already holds", async () => {
    await sync();
    const [sent, asked] = [twitter.requests.length, embed.asked.length];
    clock.advance(DAY_MS);

    expect(await run(SyncForm.DryRun)).toMatchObject({ exitCode: 6, report: { context: [] } });
    expect(twitter.requests).toHaveLength(sent);

    expect((await sync()).exitCode).toBe(0);
    // The account check and the two head reads, each ending with the head read again.
    expect(countBy(twitter.requests.slice(sent), (request) => request.operation)).toEqual({
      account: 1,
      Bookmarks: 4,
      Likes: 4,
    });
    expect(embed.asked).toHaveLength(asked);
  });

  it("goes on after a kill at any request, repeating no conversation it was answered", async () => {
    await sync();
    const total = twitter.requests.length;
    const [saves, tweets] = [savesHeld(root), tweetsHeld(root)];

    for (let killedAt = 1; killedAt <= total; killedAt += 1) {
      clock = new FakeClock();
      twitter = serve();
      const store = tempStore();
      const left = tempStore();
      roots.push(store, left);
      // What a kill leaves on disk while request `killedAt` is out: the store as it is then.
      const { fetch: answer } = twitter;
      twitter.fetch = Object.assign(
        async (...args: Parameters<typeof fetch>): Promise<Response> => {
          if (twitter.requests.length === killedAt - 1) {
            cpSync(store, left, { recursive: true });
          }
          return answer(...args);
        },
        { preconnect: (): void => undefined },
      );
      await sync(store);
      const answered = twitter.requests
        .slice(0, killedAt - 1)
        .filter((request) => request.operation === "TweetDetail").length;
      const before = conversationsAsked().slice(0, answered);
      const { lock, state } = storePaths(left);
      expect(readState(state).requests).toHaveLength(killedAt);
      writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: "killed" }));

      const resumedAt = twitter.requests.length;
      twitter.fetch = answer;
      expect((await sync(left)).exitCode).toBe(0);
      const after = conversationsAsked(resumedAt);
      expect([...before, ...after].toSorted()).toEqual(EVERY_CONVERSATION);
      expect(savesHeld(left)).toEqual(saves);
      expect(tweetsHeld(left)).toEqual(tweets);
      // Every request of both runs was counted, the one the kill cut off included.
      expect(readState(state).requests).toHaveLength(
        killedAt + twitter.requests.length - resumedAt,
      );
    }
    // Two whole runs for each request of the first: more than the default 5 s on a busy machine.
  }, 60_000);

  it("never sends more than its cap of 5 in any 24 hours", async () => {
    settings = { ...settings, dailyRequests: 5 };
    const sentAt: number[] = [];
    const { fetch: answer } = twitter;
    twitter.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        sentAt.push(clock.now().getTime());
        return answer(...args);
      },
      { preconnect: (): void => undefined },
    );
    expect(await sync()).toMatchObject({
      exitCode: 3,
      report: { outcome: "budget", requests: { loggedIn: 5 } },
    });
    for (let hour = 0; hour < 72; hour += 7) {
      clock.advance(7 * 60 * 60 * 1000);
      await sync();
    }
    expect(sentAt.length).toBeGreaterThan(5);
    for (const at of sentAt) {
      const window = sentAt.filter((other) => other > at - DAY_MS && other <= at);
      expect(window.length).toBeLessThanOrEqual(5);
    }
  });

  it("counts every retry the client makes, and stops one at the cap", async () => {
    // Every conversation answers 404 first, which the client retries by POST and by query ID.
    const healthy = serve();
    twitter = new FakeTwitter().route((url) =>
      url.pathname.endsWith("/TweetDetail") ? { status: 404, body: "" } : healthy.answer(url),
    );
    settings = { ...settings, dailyRequests: 12 };
    expect((await sync()).exitCode).toBe(3);
    expect(twitter.requests).toHaveLength(12);
    expect(twitter.requests.filter((request) => request.method === "POST").length).toBeGreaterThan(
      0,
    );
    const recorded = readState(storePaths(root).state).requests.map((request) => request.operation);
    expect(recorded).toEqual(twitter.requests.map((request) => operationOf(request.url.href)));
  });

  it("halts at a lock in the middle of a run, sends nothing meanwhile, and runs on once resumed", async () => {
    let locked = true;
    twitter = new FakeTwitter().route((url) =>
      locked && url.pathname.endsWith("/TweetDetail") && twitter.count("TweetDetail") === 2
        ? {
            status: 403,
            body: JSON.stringify({ errors: [{ code: 326, message: "invented lock" }] }),
          }
        : undefined,
    );
    const healthy = serve();
    twitter.route((url) => healthy.answer(url));

    expect(await sync()).toMatchObject({ exitCode: 5, report: { outcome: "halted" } });
    expect(readHalt(root)).toMatchObject({ reason: "locked", operation: "TweetDetail" });
    const [sent, asked] = [twitter.requests.length, embed.asked.length];
    expect(conversationsAsked()).toHaveLength(2);
    // The saves the head reads found are kept, and the index is readable.
    expect(savesHeld(root).flat()).toHaveLength(7);
    expect(rowsOf(root, "SELECT * FROM collection_items")).toHaveLength(7);

    clock.advance(60_000);
    expect((await sync()).exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(sent);
    expect(embed.asked).toHaveLength(asked);

    locked = false;
    expect((await run(SyncForm.Resume)).exitCode).toBe(0);
    expect(twitter.requests).toHaveLength(sent + 1);
    expect((await sync()).exitCode).toBe(0);
    expect(tweetsHeld(root)).toEqual(EVERY_TWEET.toSorted());
  });

  it("removes nothing from a list Twitter cuts short, and says how many saves lie below", async () => {
    bookmarks = Array.from({ length: 130 }, (_, index) => tid(100 + index));
    likes = [];
    // Conversations are beside the point here: none is answered.
    settings = { ...settings, dailyRequests: 100 };
    await sync();
    const all = bookmarks;
    bookmarks = all.filter((_, index) => index < 10 && index !== 3);

    for (let week = 1; week <= 2; week += 1) {
      clock.advance(8 * DAY_MS);
      const { report } = await sync();
      expect(
        readLedgerWalks(root, LedgerList.Bookmarks)
          .filter((walk) => walk.kind === WalkKind.Full)
          .map((walk) => walk.ended),
      ).toEqual(Array.from({ length: week }, () => WalkEnd.CutShort));
      expect(report?.removed?.bookmarks).toBe(week === 1 ? 1 : 0);
    }
    const { status } = await run(SyncForm.Status);
    expect(status?.collections.bookmarks).toMatchObject({
      present: 129,
      removed: 1,
      belowListEnd: 120,
      lastClosedWalk: { ended: WalkEnd.CutShort },
    });
    expect(new Ledger(storePaths(root)).get(LedgerList.Bookmarks, tid(103))?.status).toBe(
      SaveStatus.Removed,
    );
  });

  it("rebuilds from the archive and the ledger what the runs built", async () => {
    await sync();
    const held = tweetsHeld(root);
    rmSync(storePaths(root).index);
    expect(await run(SyncForm.DryRun)).toMatchObject({ exitCode: 1 });

    expect(await run(SyncForm.Rebuild)).toMatchObject({
      exitCode: 0,
      report: { outcome: "complete", tweets: held.length, saves: 7, problemResponses: [] },
    });
    expect(tweetsHeld(root)).toEqual(held);
    expect(existsSync(storePaths(root).lock)).toBe(false);
  });
});
