import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { range } from "es-toolkit";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { runSync, SyncForm, type SyncEnvironment, type SyncReport } from "../src/commands/sync.js";
import { ACCOUNT_CHECK_URL } from "../src/lib/account-check.js";
import { HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { readArchiveEntry } from "../src/lib/response-archive.js";
import { readFollowReads, readLedgerWalks } from "../src/lib/store/ledger-read.js";
import {
  LedgerList,
  ledgerWalksFile,
  SaveEventType,
  SaveStatus,
  WalkKind,
} from "../src/lib/store/ledger-schema.js";
import { type StorePaths, storePaths } from "../src/lib/store/location.js";
import { recordRequest } from "../src/lib/store/request-record.js";
import { ContextNeed, ContextRoute } from "../src/lib/sync/context.js";
import { SyncOutcome } from "../src/lib/sync/outcome.js";
import { Ledger, readAccount } from "../src/lib/sync/ledger.js";
import { TweetContent } from "../src/lib/store/index-facts.js";
import { FollowListName, WalkEnd } from "../src/lib/sync/lists.js";
import { WriterLock } from "../src/lib/sync/lock.js";
import type { SyncStatus } from "../src/lib/sync/report.js";
import { DEFAULT_SYNC_SETTINGS, type SyncSettings } from "../src/lib/sync/run.js";
import { readState } from "../src/lib/sync/state.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  ACCOUNT,
  bookmarkRank,
  FakeClock,
  FakeEmbed,
  FakeIndex,
  FakeTwitter,
  noGrok,
  NO_FACTS,
  pageBody,
  pagesOf,
  requestCursor,
  tempStore,
  tid,
} from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const LOCKED = JSON.stringify({
  errors: [{ code: 326, message: "This account is temporarily locked. (invented wording)" }],
});

/** Ten bookmarks saved two months before the tests' clock, newest first. */
const BOOKMARKS = Array.from({ length: 10 }, (_, index) => tid(11 + index));
/** Two bookmarks saved after those, newest first; a list holds them only where a test adds them. */
const NEWER = [tid(1), tid(2)];
const RANKS = new Map(
  [...NEWER, ...BOOKMARKS].map((id, index) => [
    id,
    bookmarkRank("2026-01-01T00:00:00.000Z", 100 - index),
  ]),
);
const LIKES = [tid(21), tid(22), tid(23)];

describe("bird sync", () => {
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let twitter: FakeTwitter;
  let embed: FakeEmbed;
  let index: FakeIndex;
  let stopping: boolean;
  /** What Twitter serves now; tests change it between runs. */
  let bookmarks: string[];
  let likes: string[];
  let settings: SyncSettings;

  const env = (): SyncEnvironment => ({
    now: clock.now,
    sleep: clock.sleep,
    random: () => 0,
    stopRequested: () => stopping,
    embedClient: embed,
    grok: noGrok,
    index: () => index,
    withIndexCopy: (_storeDir, work) => work((id) => index.facts(id)),
    reader: async (gate) =>
      new TwitterClient({
        cookies: validCookies,
        fetch: twitter.fetch,
        autoRefreshQueryIds: false,
        gate,
      }),
  });

  /** Runs a form that reports an outcome. */
  const sync = async (
    form: SyncForm = SyncForm.Run,
    tweetId?: string,
  ): Promise<{ exitCode: number; report: SyncReport }> => {
    const result = await runSync(
      { form, root, settings, ...(tweetId === undefined ? {} : { tweetId }) },
      env(),
    );
    if ("status" in result) {
      throw new Error("expected an outcome, got the store's status");
    }
    return result;
  };

  const report = async (form: SyncForm = SyncForm.Run): Promise<SyncReport> =>
    (await sync(form)).report;

  const status = async (): Promise<SyncStatus> => {
    const result = await runSync({ form: SyncForm.Status, root, settings }, env());
    if (!("status" in result)) {
      throw new Error("expected the store's status");
    }
    return result.status;
  };

  /** A Twitter that serves the account, both save lists and both follow lists. */
  const serve = (): FakeTwitter =>
    new FakeTwitter()
      .account()
      .route((url) => {
        if (!url.pathname.endsWith("/Bookmarks")) {
          return undefined;
        }
        return pagesOf(LedgerList.Bookmarks, bookmarks, { ranks: RANKS }).get(requestCursor(url));
      })
      .route((url) =>
        url.pathname.endsWith("/Likes")
          ? pagesOf(LedgerList.Likes, likes).get(requestCursor(url))
          : undefined,
      )
      .list(FollowListName.Following, pagesOf(FollowListName.Following, [tid(31), tid(32)]))
      .list(FollowListName.Followers, pagesOf(FollowListName.Followers, [tid(41)]));

  const entry = (list: LedgerList, id: string) => new Ledger(paths).get(list, id);
  const cursorsOf = (purpose: string): Array<string | null> =>
    readState(paths.state)
      .requests.filter((request) => request.purpose === purpose && request.answered !== undefined)
      .map((request) => requestCursor(readArchiveEntry(paths.archive, request.answered ?? "").url));

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(root);
    clock = new FakeClock();
    embed = new FakeEmbed();
    index = new FakeIndex().settle([...BOOKMARKS, ...LIKES]);
    stopping = false;
    bookmarks = [...BOOKMARKS];
    likes = [...LIKES];
    settings = { ...DEFAULT_SYNC_SETTINGS };
    twitter = serve();
    spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it("collects both lists and the follow lists on a first run, and records what it sent", async () => {
    const result = await sync();
    const printed = result.report;

    expect(result.exitCode).toBe(0);
    expect(printed.outcome).toBe(SyncOutcome.Complete);
    expect(printed.added).toEqual({ likes: 3, bookmarks: 10 });
    expect(printed.requests?.loggedIn).toBe(twitter.requests.length);
    expect(readState(paths.state).requests).toHaveLength(twitter.requests.length);
    expect(readState(paths.state).lastRun?.outcome).toBe(SyncOutcome.Complete);
    expect(readAccount(paths)).toEqual({ userId: ACCOUNT.id, username: ACCOUNT.username });

    const ledger = new Ledger(paths);
    expect(ledger.entries(LedgerList.Bookmarks).map((saved) => saved.tweetId)).toEqual(BOOKMARKS);
    expect(ledger.entries(LedgerList.Likes).map((saved) => saved.tweetId)).toEqual(LIKES);
    expect(entry(LedgerList.Bookmarks, tid(11))).toMatchObject({
      status: SaveStatus.Present,
      sortIndex: RANKS.get(tid(11)),
    });

    // Each head read reached the end of its list, so no second walk of the whole list follows.
    const walks = readLedgerWalks(paths.root, LedgerList.Bookmarks);
    expect(walks.map((walk) => [walk.kind, walk.ended])).toEqual([
      [WalkKind.Head, WalkEnd.ListEnd],
    ]);
    expect(walks[0]?.pages).toHaveLength(6);
    expect(twitter.count("Bookmarks")).toBe(6);
    expect(readState(paths.state).openWalks).toEqual([]);

    const follows = readFollowReads(paths.root);
    expect(follows).toHaveLength(1);
    expect(follows[0]?.pages.map((name) => name.split("-").at(-2))).toEqual(["Following", "json"]);
    // Everything is one request at a time, spaced per endpoint.
    expect(clock.slept).toBeGreaterThan(60_000);
    expect(index.updates).toBeGreaterThan(0);
  });

  it("shows a recent unbookmark the next day, and says why the save left", async () => {
    await sync();
    bookmarks = BOOKMARKS.filter((id) => id !== tid(12) && id !== tid(18));
    embed.tweet(tid(12));
    clock.advance(DAY_MS);
    const second = await report();

    expect(second.outcome).toBe(SyncOutcome.Complete);
    expect(second.removed).toEqual({ likes: 0, bookmarks: 1 });
    // Three pages of known saves and the head again: the walk stops at depth.
    const walk = readLedgerWalks(paths.root, LedgerList.Bookmarks).at(-1);
    expect(walk).toMatchObject({ kind: WalkKind.Head, ended: WalkEnd.Depth });
    expect(walk?.pages).toHaveLength(4);
    expect(entry(LedgerList.Bookmarks, tid(12))).toMatchObject({ status: SaveStatus.Removed });
    expect(entry(LedgerList.Bookmarks, tid(12))?.events.at(-1)).toMatchObject({
      type: SaveEventType.Removed,
      walk: walk?.id ?? "",
      why: "still served, so unbookmarked",
    });
    expect(embed.asked).toEqual(["20", tid(12)]);
    // Tweet 18 sat below what the head read showed: nothing is said of it yet.
    expect(entry(LedgerList.Bookmarks, tid(18))?.status).toBe(SaveStatus.Present);
  });

  it("finds an older unbookmark in the weekly walk, and the oldest save's only in a second one", async () => {
    await sync();
    bookmarks = BOOKMARKS.filter((id) => id !== tid(18) && id !== tid(20));
    clock.advance(8 * DAY_MS);
    const weekly = await report();

    expect(weekly.removed?.bookmarks).toBe(1);
    const walk = readLedgerWalks(paths.root, LedgerList.Bookmarks).at(-1);
    expect(walk).toMatchObject({
      kind: WalkKind.Full,
      ended: WalkEnd.ListEnd,
      unconfirmed: [tid(20)],
    });
    expect(entry(LedgerList.Bookmarks, tid(18))?.events.at(-1)).toMatchObject({
      type: SaveEventType.Removed,
      walk: walk?.id,
      why: "gone from Twitter",
    });
    expect(entry(LedgerList.Bookmarks, tid(20))?.status).toBe(SaveStatus.Present);

    clock.advance(DAY_MS);
    expect((await report()).removed?.bookmarks).toBe(0);
    expect(readLedgerWalks(paths.root, LedgerList.Bookmarks).at(-1)?.kind).toBe(WalkKind.Head);

    clock.advance(7 * DAY_MS);
    expect((await report()).removed?.bookmarks).toBe(1);
    expect(entry(LedgerList.Bookmarks, tid(20))?.status).toBe(SaveStatus.Removed);
  });

  it("restores a removed save the list shows again", async () => {
    await sync();
    bookmarks = BOOKMARKS.filter((id) => id !== tid(12));
    clock.advance(DAY_MS);
    await sync();
    bookmarks = [...BOOKMARKS];
    clock.advance(DAY_MS);
    await sync();

    expect(entry(LedgerList.Bookmarks, tid(12))?.status).toBe(SaveStatus.Present);
    expect(entry(LedgerList.Bookmarks, tid(12))?.events.map((event) => event.type)).toEqual([
      SaveEventType.Added,
      SaveEventType.Removed,
      SaveEventType.Restored,
    ]);
  });

  it("stops at its cap with the budget outcome, and the next run sends nothing", async () => {
    settings = { ...settings, dailyRequests: 3 };
    const first = await sync();

    expect(first.exitCode).toBe(3);
    expect(first.report).toMatchObject({ outcome: "budget", requests: { loggedIn: 3 } });
    expect(twitter.requests).toHaveLength(3);
    // What the pages showed is kept.
    expect(new Ledger(paths).entries(LedgerList.Bookmarks)).toHaveLength(4);

    const second = await sync();
    expect(second.exitCode).toBe(3);
    expect(twitter.requests).toHaveLength(3);

    clock.advance(DAY_MS + 60_000);
    expect((await sync()).report).toMatchObject({ requests: { loggedIn: 3 } });
  });

  it("reports busy and sends nothing while another run holds the store", async () => {
    const held = WriterLock.acquire(paths.lock);
    const result = await sync();

    expect(result.exitCode).toBe(4);
    expect(result.report).toMatchObject({ outcome: "busy" });
    expect(twitter.requests).toEqual([]);
    held?.release();
    expect((await sync()).exitCode).toBe(0);
  });

  it("takes over the lock of a run that died", async () => {
    writeFileSync(paths.lock, JSON.stringify({ pid: 2 ** 22 + 12345, token: "left-behind" }));
    expect((await sync()).exitCode).toBe(0);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("halts on a lock, sends nothing while halted, and resumes only after a passing check", async () => {
    twitter = new FakeTwitter()
      .account()
      .route((url) =>
        url.pathname.endsWith("/Bookmarks") ? { status: 403, body: LOCKED } : undefined,
      );
    const locked = await sync();

    expect(locked.exitCode).toBe(5);
    expect(locked.report).toMatchObject({ outcome: "halted" });
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Locked, operation: "Bookmarks" });
    // The account check, and the one request that met the lock.
    expect(twitter.requests).toHaveLength(2);

    const refused = await sync();
    expect(refused.exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(2);
    expect(readState(paths.state).lastRun?.outcome).toBe(SyncOutcome.Halted);
    expect((await sync(SyncForm.Tweet, tid(99))).exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(2);

    // Still locked: the one check is sent, meets the lock, and the halt stays.
    twitter = new FakeTwitter().route(() => ({ status: 403, body: LOCKED }));
    const stillLocked = await sync(SyncForm.Resume);
    expect(stillLocked.exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(1);
    expect(readHalt(root)).toBeDefined();

    // No answer: the halt stays.
    twitter = new FakeTwitter().route(() => "no response");
    expect((await sync(SyncForm.Resume)).exitCode).toBe(5);
    expect(readHalt(root)).toBeDefined();

    twitter = serve();
    const resumed = await sync(SyncForm.Resume);
    expect(resumed.exitCode).toBe(0);
    expect(twitter.requests.map((request) => request.operation)).toEqual(["account"]);
    expect(readHalt(root)).toBeUndefined();
    expect((await sync()).exitCode).toBe(0);
  });

  it.each<[string, string | undefined, HaltReason, string]>([
    ["the page for locked accounts", "/account/access", HaltReason.Locked, "halted since"],
    ["a login page", "/i/flow/login", HaltReason.Auth, "Only a person can clear it"],
    ["a 404", undefined, HaltReason.Locked, "no clear answer (HTTP 404)"],
  ])("keeps the halt when --resume meets %s", async (_name, location, reason, said) => {
    setHalt(root, {
      since: "2026-03-01T11:00:00.000Z",
      reason: HaltReason.Locked,
      status: 200,
      operation: "Likes",
      detail: "",
    });
    twitter = new FakeTwitter().route(() =>
      location === undefined
        ? { status: 404, body: "" }
        : { status: 302, body: "", headers: { location } },
    );
    const resumed = await sync(SyncForm.Resume);
    expect(resumed.exitCode).toBe(5);
    expect(resumed.report.detail).toStartWith("the halt stays: ");
    expect(resumed.report.detail).toContain(said);
    expect(readHalt(root)?.reason).toBe(reason);
    expect(twitter.requests.map((request) => request.url.href)).toEqual([ACCOUNT_CHECK_URL]);
  });

  it("requests nothing on --resume when no halt is in force", async () => {
    const result = await sync(SyncForm.Resume);
    expect(result.report).toMatchObject({ outcome: "complete", detail: "no halt is in force" });
    expect(twitter.requests).toEqual([]);
  });

  it("refuses to resume into another account's session", async () => {
    await sync();
    setHalt(root, {
      since: "",
      reason: HaltReason.Auth,
      status: 401,
      operation: "Likes",
      detail: "",
    });
    twitter = new FakeTwitter().account({ id: "4200000000000000002", username: "invented_other" });

    expect((await sync(SyncForm.Resume)).exitCode).toBe(5);
    expect(readHalt(root)).toBeDefined();
  });

  it("refuses an account whose id isn't one, and stays able to run", async () => {
    twitter = new FakeTwitter().account({ id: "invented", username: "invented_owner" });
    expect((await sync()).exitCode).toBe(1);
    expect(twitter.requests).toHaveLength(1);
    expect(existsSync(paths.account)).toBe(false);
    twitter = serve();
    expect((await sync()).exitCode).toBe(0);
  });

  it("halts when the account check is sent to the page for locked accounts, and follows it nowhere", async () => {
    twitter = new FakeTwitter().route(() => ({
      status: 302,
      body: "",
      headers: { location: "https://x.com/account/access" },
    }));
    expect((await sync()).exitCode).toBe(5);
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Locked, status: 302 });
    expect(twitter.requests.map((request) => request.url.href)).toEqual([ACCOUNT_CHECK_URL]);
  });

  it("ends without halting when the account check gets no clear answer", async () => {
    twitter = new FakeTwitter().route(() => ({ status: 500, body: "" }));
    const result = await sync();

    expect(result.exitCode).toBe(1);
    expect(result.report).toMatchObject({ outcome: "error" });
    expect(readHalt(root)).toBeUndefined();
    expect(twitter.count("Bookmarks")).toBe(0);
  });

  it("reports an error, without halting, when a list answers 403 and names no lock", async () => {
    twitter = new FakeTwitter()
      .account()
      .route((url) =>
        url.pathname.endsWith("/Bookmarks")
          ? { status: 403, body: '{"errors":[{"code":200,"message":"Forbidden."}]}' }
          : undefined,
      )
      .list(LedgerList.Likes, pagesOf(LedgerList.Likes, LIKES))
      .list(FollowListName.Following, pagesOf(FollowListName.Following, []))
      .list(FollowListName.Followers, pagesOf(FollowListName.Followers, []));
    const result = await report();

    expect(result.outcome).toBe(SyncOutcome.Error);
    expect(result.detail).toContain("the head of bookmarks could not be read");
    expect(readHalt(root)).toBeUndefined();
    expect(result.walks?.find((walk) => walk.id.startsWith("bookmarks"))?.ended).toBe(
      WalkEnd.Abandoned,
    );
    expect(result.added?.likes).toBe(3);
  });

  it("stops the run when a response can't be archived", async () => {
    const healthy = serve();
    twitter = new FakeTwitter().route((url) => {
      if (url.pathname.endsWith("/Bookmarks")) {
        writeFileSync(paths.archive, "a file where the archive belongs");
      }
      return healthy.answer(url);
    });
    const result = await sync();

    expect(result.exitCode).toBe(1);
    expect(result.report.detail).toContain("could not be archived");
    // The account check, which isn't archived, and the first page.
    expect(twitter.requests).toHaveLength(2);
  });

  it("goes on with a walk of the whole list after a stop, repeating no answered request", async () => {
    await sync();
    clock.advance(8 * DAY_MS);
    // Stop two pages into the weekly walk, which follows the two head reads.
    const before = twitter.requests.length;
    twitter.route(() => undefined);
    const original = twitter.fetch;
    twitter.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const response = await original(...args);
        stopping = twitter.requests.length - before >= 1 + 4 + 3 + 2;
        return response;
      },
      { preconnect: (): void => undefined },
    );
    const stopped = await sync();
    expect(stopped.exitCode).toBe(1);
    expect(stopped.report.detail).toBe("stopped by a signal");
    const [open] = readState(paths.state).openWalks;
    expect(open).toMatchObject({ list: "bookmarks", kind: WalkKind.Full });
    expect(open?.pages).toHaveLength(2);

    stopping = false;
    twitter.fetch = original;
    const resumed = await report();
    expect(resumed.outcome).toBe(SyncOutcome.Complete);
    expect(resumed.walks).toContainEqual({ id: open?.id ?? "", ended: WalkEnd.ListEnd });
    const cursors = cursorsOf(open?.id ?? "");
    // Five pages down, then the head again: each asked once across the two runs.
    expect(cursors).toHaveLength(6);
    expect(new Set(cursors.slice(0, 5)).size).toBe(5);
    expect(cursors.at(-1)).toBeNull();
  });

  it("adopts a response that arrived just before a run died, instead of asking again", async () => {
    await sync();
    clock.advance(8 * DAY_MS);
    // The dying run: stop after the weekly walk's first page, then forget that its answer was
    // recorded, as a kill between archiving a response and recording it leaves things.
    const before = twitter.requests.length;
    const original = twitter.fetch;
    twitter.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const response = await original(...args);
        stopping = twitter.requests.length - before >= 1 + 4 + 3 + 1;
        return response;
      },
      { preconnect: (): void => undefined },
    );
    await sync();
    const state = readState(paths.state);
    const [open] = state.openWalks;
    expect(open?.pages).toHaveLength(1);
    writeFileSync(
      paths.state,
      JSON.stringify({
        ...state,
        openWalks: [{ ...open, pages: [] }],
        requests: state.requests.map((request) =>
          request.purpose === open?.id ? { ...request, answered: undefined } : request,
        ),
      }),
    );

    stopping = false;
    twitter.fetch = original;
    expect((await report()).outcome).toBe(SyncOutcome.Complete);
    const cursors = cursorsOf(open?.id ?? "");
    expect(cursors.filter((cursor) => cursor === null)).toHaveLength(2);
    expect(cursors).toHaveLength(6);
    expect(readLedgerWalks(paths.root, LedgerList.Bookmarks).at(-1)?.pages).toHaveLength(6);
  });

  it("fetches a new save's conversation, then what the index still lacks, by the cheapest route", async () => {
    const quoted = tid(77);
    index = new FakeIndex().settle([...BOOKMARKS.slice(1), ...LIKES]);
    index.onUpdate = () => {
      // The index after each fetch: the conversation names a quoted tweet, which embed supplies.
      if (twitter.count("TweetDetail") > 0) {
        index.settle([tid(11)]);
        const held = index.held.get(tid(11));
        if (held) {
          index.held.set(tid(11), { ...held, quotes: quoted });
        }
      }
      if (embed.asked.includes(quoted)) {
        index.settle([quoted]);
      }
    };
    embed.tweet(quoted);
    twitter.route((url) =>
      url.pathname.endsWith("/TweetDetail")
        ? {
            body: JSON.stringify({
              data: { threaded_conversation_with_injections_v2: { instructions: [] } },
            }),
          }
        : undefined,
    );
    const result = await report();

    expect(result.outcome).toBe(SyncOutcome.Complete);
    expect(twitter.count("TweetDetail")).toBe(1);
    expect(embed.asked).toEqual(["20", quoted]);
    expect(result.requests?.embed).toBe(2);
    expect(readState(paths.state).attempts).toEqual({});
  });

  it("reads a conversation again after the new saves', before it fills older ones", async () => {
    await sync();
    const [fresh, older, again] = [tid(1), tid(11), tid(23)];
    bookmarks = [fresh, ...BOOKMARKS];
    index.held.delete(older);
    const posted = clock.now().getTime() - DAY_MS;
    index.held.set(again, {
      ...NO_FACTS,
      content: TweetContent.LoggedIn,
      publishedAt: posted,
      conversationAt: new Date(posted).toISOString(),
    });
    twitter.route((url) =>
      url.pathname.endsWith("/TweetDetail") ? { body: JSON.stringify({ data: {} }) } : undefined,
    );
    clock.advance(DAY_MS);
    expect((await report(SyncForm.DryRun)).context?.map((request) => request.tweetId)).toEqual([
      again,
      older,
    ]);
    await sync();
    const asked = twitter.requests
      .filter((request) => request.operation === "TweetDetail")
      .map((request) => JSON.parse(request.url.searchParams.get("variables") ?? "{}").focalTweetId);
    expect(asked).toEqual([fresh, again, older]);
  });

  it("counts a fetch that left its gap open, and parks it after three tries", async () => {
    index = new FakeIndex().settle([...BOOKMARKS.slice(1), ...LIKES]);
    twitter.route((url) =>
      url.pathname.endsWith("/TweetDetail") ? { status: 500, body: "" } : undefined,
    );
    for (let day = 0; day < 4; day += 1) {
      await sync();
      clock.advance(DAY_MS);
    }
    const key = `logged-in:${tid(11)}:`;
    expect(readState(paths.state).attempts[key]?.count).toBe(3);
  });

  it("fetches one tweet's context on request without making it a save", async () => {
    const asked = tid(99);
    index.onUpdate = () => {
      if (twitter.count("TweetDetail") > 0) {
        index.settle([asked]);
      }
    };
    twitter.route((url) =>
      url.pathname.endsWith("/TweetDetail") ? { body: JSON.stringify({ data: {} }) } : undefined,
    );
    const result = await sync(SyncForm.Tweet, asked);

    expect(result.exitCode).toBe(0);
    expect(twitter.requests.map((request) => request.operation)).toEqual([
      "account",
      "TweetDetail",
    ]);
    expect(entry(LedgerList.Bookmarks, asked)).toBeUndefined();
    expect(entry(LedgerList.Likes, asked)).toBeUndefined();
  });

  it("plans a dry run from the store and requests nothing", async () => {
    await sync();
    const sent = twitter.requests.length;
    index = new FakeIndex().settle(BOOKMARKS.slice(1));
    clock.advance(8 * DAY_MS);
    const result = await sync(SyncForm.DryRun);

    expect(result.exitCode).toBe(6);
    expect(result.report).toMatchObject({ outcome: "dry_run", halted: false, requestsLeft: 300 });
    const plan = result.report;
    expect(plan.steps?.map((step) => step.step)).toEqual([
      "account check",
      "head of bookmarks",
      "head of likes",
      "walk of all bookmarks",
      "following and followers",
      "context of saves",
      "context and removal reasons by the embed endpoint",
    ]);
    expect(plan.steps?.find((step) => step.step === "context of saves")?.atLeast).toBe(4);
    expect(plan.context).toContainEqual({
      tweetId: tid(11),
      route: ContextRoute.LoggedIn,
      need: ContextNeed.Conversation,
    });
    expect(twitter.requests).toHaveLength(sent);
    expect(embed.asked).toEqual([]);
    expect(existsSync(paths.lock)).toBe(false);
  });

  it("prints status from the store, halted or not, and requests nothing", async () => {
    await sync();
    const sent = twitter.requests.length;
    setHalt(root, {
      since: "",
      reason: HaltReason.Locked,
      status: 403,
      operation: "Likes",
      detail: "",
    });
    expect(await status()).toMatchObject({
      store: root,
      halt: { reason: "locked" },
      lastRun: { outcome: "complete" },
      collections: {
        bookmarks: {
          present: 10,
          removed: 0,
          belowListEnd: 0,
          lastClosedWalk: { kind: "head", pages: 6 },
        },
        likes: { present: 3 },
      },
      requests: {
        sync: { cap: 300, sent, left: 300 - sent, byOperation: { Bookmarks: 6, Likes: 3 } },
        account: { cap: 5500, sent, left: 5500 - sent },
        otherCommands: {},
        embed: { sent: 0 },
      },
    });
    expect(twitter.requests).toHaveLength(sent);
  });

  it("counts other commands' requests apart from its own in status", async () => {
    await sync();
    const sent = twitter.requests.length;
    recordRequest(paths.requests, "Bookmarks", clock.now());
    expect((await status()).requests).toMatchObject({
      sync: { sent },
      account: { sent: sent + 1 },
      otherCommands: { Bookmarks: 1 },
    });
  });

  it("sends nothing and ends as at its cap when the account is at its limit", async () => {
    await sync();
    const sent = twitter.requests.length;
    settings = { ...settings, accountDailyRequests: sent };
    const result = await sync();
    expect(result.exitCode).toBe(3);
    expect(result.report.detail).toContain(`the account made ${sent} logged-in requests`);
    expect(twitter.requests).toHaveLength(sent);
    expect((await status()).requests).toMatchObject({
      sync: { cap: 300, sent },
      account: { cap: sent, sent, left: 0 },
    });
    expect((await sync(SyncForm.DryRun)).report.requestsLeft).toBe(0);

    // A person's --resume waits for the limit too, and the halt stays.
    setHalt(root, {
      since: "",
      reason: HaltReason.Locked,
      status: 200,
      operation: "TweetDetail",
      detail: "",
    });
    const resumed = await sync(SyncForm.Resume);
    expect(resumed.exitCode).toBe(5);
    expect(resumed.report.detail).toContain("the halt stays: the account made");
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
    expect(twitter.requests).toHaveLength(sent);
  });

  it("shows when each head was last read whole, which a blocked or failed run doesn't move", async () => {
    const headReads = async (): Promise<Array<string | null>> => {
      const { collections } = await status();
      return [collections.bookmarks.headReadAt, collections.likes.headReadAt];
    };
    expect(await headReads()).toEqual([null, null]);
    await sync();
    const first = await headReads();
    expect(first.every((at) => at !== null && Date.parse(at) <= clock.now().getTime())).toBe(true);

    // A run the account's limit blocks ends as at the cap and reads no head.
    clock.advance(DAY_MS / 2);
    settings = { ...settings, accountDailyRequests: 1 };
    expect((await sync()).exitCode).toBe(3);
    expect(await headReads()).toEqual(first);

    // Of the two lists, only the one that could be read moves on.
    clock.advance(DAY_MS);
    settings = { ...DEFAULT_SYNC_SETTINGS };
    const healthy = serve();
    twitter = new FakeTwitter().route((url) =>
      url.pathname.endsWith("/Bookmarks") ? { status: 500, body: "" } : healthy.answer(url),
    );
    await sync();
    const [bookmarksRead, likesRead] = await headReads();
    expect(bookmarksRead).toBe(first[0] ?? "");
    expect(Date.parse(likesRead ?? "")).toBeGreaterThan(Date.parse(first[1] ?? ""));
  });

  it("walks a whole list over several days, and removes a save only once it is done", async () => {
    likes = range(200, 260).map(tid);
    index.settle(likes);
    await sync();
    const all = likes;
    const gone = tid(240);
    likes = all.filter((id) => id !== gone);
    clock.advance(31 * DAY_MS);
    settings = { ...settings, dailyRequests: 18, bookmarksWalkDays: 365 };

    const openWalk = () =>
      readState(paths.state).openWalks.find((walk) => walk.kind === WalkKind.Full);
    let days = 0;
    let id = "";
    let asked: Array<string | null> = [];
    do {
      const result = await report();
      id = openWalk()?.id ?? id;
      asked = [...asked, ...cursorsOf(id)];
      days += 1;
      if (openWalk()) {
        expect(result.outcome).toBe(SyncOutcome.Budget);
        expect(result.removed).toEqual({ likes: 0, bookmarks: 0 });
        expect(entry(LedgerList.Likes, gone)?.status).toBe(SaveStatus.Present);
      }
      clock.advance(DAY_MS + 60 * 60_000);
    } while (openWalk() && days < 10);

    expect(days).toBeGreaterThanOrEqual(3);
    // Thirty pages down, each asked once over all the days, then the head again.
    expect(asked.filter((cursor) => cursor !== null)).toHaveLength(29);
    expect(new Set(asked).size).toBe(30);
    expect(asked.filter((cursor) => cursor === null)).toHaveLength(2);
    expect(asked.at(-1)).toBeNull();
    const walk = readLedgerWalks(paths.root, LedgerList.Likes).find((one) => one.id === id);
    expect(walk).toMatchObject({ kind: WalkKind.Full, ended: WalkEnd.ListEnd });
    const removed = new Ledger(paths)
      .entries(LedgerList.Likes)
      .filter((save) => save.status === SaveStatus.Removed);
    expect(removed.map((save) => save.tweetId)).toEqual([gone]);
    expect(removed[0]?.events.at(-1)).toMatchObject({ type: SaveEventType.Removed, walk: id });
  });

  it("rebuilds the index under the lock, requesting nothing", async () => {
    const result = await sync(SyncForm.Rebuild);
    expect(result.exitCode).toBe(0);
    expect(result.report).toMatchObject({ problemResponses: [], tweets: 0 });
    expect(index.rebuilds).toBe(1);
    expect(twitter.requests).toEqual([]);
  });

  it("keeps a new pair of follow lists only when both were read whole", async () => {
    twitter = new FakeTwitter()
      .account()
      .list(LedgerList.Bookmarks, pagesOf(LedgerList.Bookmarks, []))
      .list(LedgerList.Likes, pagesOf(LedgerList.Likes, []))
      .list(FollowListName.Following, pagesOf(FollowListName.Following, [tid(31)]))
      .route((url) =>
        url.pathname.endsWith("/followers/list.json") ? { status: 500, body: "" } : undefined,
      );
    expect((await report()).outcome).toBe(SyncOutcome.Complete);
    expect(readFollowReads(paths.root)).toEqual([]);
    const sent = twitter.count("Following");

    // Tried again a day later, not on the next run.
    await sync();
    expect(twitter.count("Following")).toBe(sent);
    clock.advance(DAY_MS);
    await sync();
    expect(twitter.count("Following")).toBe(sent + 1);
  });

  it("records only the pages of a follow read that count, not a bad answer a retry repaired", async () => {
    const [bad, good] = [[tid(31), tid(39)], [tid(31)]].map((ids) =>
      pageBody(FollowListName.Following, { ids, bottom: "0|1" }),
    );
    let asked = 0;
    const healthy = serve();
    twitter = new FakeTwitter().route((url) => {
      if (!url.pathname.endsWith("/Following")) {
        return healthy.answer(url);
      }
      asked += 1;
      return asked === 1
        ? { body: JSON.stringify({ ...JSON.parse(bad ?? ""), errors: [{ message: "invented" }] }) }
        : { body: good ?? "" };
    });
    expect((await report()).outcome).toBe(SyncOutcome.Complete);
    const pages = readFollowReads(paths.root)[0]?.pages ?? [];
    expect(pages).toHaveLength(2);
    expect(readArchiveEntry(paths.archive, pages[0] ?? "").body).toBe(good ?? "");
  });

  it("closes a walk killed between its removals and its record on the evidence it had", async () => {
    await sync();
    clock.advance(DAY_MS);
    bookmarks = BOOKMARKS.filter((id) => id !== tid(12));
    await sync();
    const file = ledgerWalksFile(paths.root, LedgerList.Bookmarks);
    const walk = readLedgerWalks(paths.root, LedgerList.Bookmarks).at(-1);
    const lines = readFileSync(file, "utf8").trimEnd().split("\n");
    writeFileSync(file, `${lines.slice(0, -1).join("\n")}\n`);
    const state = readState(paths.state);
    const { id, kind, startedAt, pages } = walk ?? {};
    const open = { id, list: LedgerList.Bookmarks, kind, startedAt, pages };
    writeFileSync(paths.state, JSON.stringify({ ...state, openWalks: [open] }));

    expect((await report()).outcome).toBe(SyncOutcome.Complete);
    const again = readLedgerWalks(paths.root, LedgerList.Bookmarks).find((one) => one.id === id);
    expect(again?.ended).toBe(WalkEnd.Depth);
    expect(entry(LedgerList.Bookmarks, tid(12))?.events.at(-1)).toMatchObject({
      type: SaveEventType.Removed,
      walk: id ?? "",
    });
  });

  it("sends no more than 600 requests a day on the walk of all Likes", async () => {
    // Every page of the walk answers 503 twice first, so an allowance counted by page would overrun.
    const ids = range(100, 1100).map(tid);
    const tries = new Map<string, number>();
    const pages = pagesOf(LedgerList.Likes, ids);
    const healthy = serve();
    twitter = new FakeTwitter().route((url) => {
      if (!url.pathname.endsWith("/Likes")) {
        return healthy.answer(url);
      }
      const cursor = requestCursor(url) ?? "";
      const tried = (tries.get(cursor) ?? 0) + 1;
      tries.set(cursor, tried);
      return tried % 3 === 0 ? pages.get(cursor || null) : { status: 503, body: "" };
    });
    settings = { ...settings, dailyRequests: 1000 };
    await sync();
    const walk = readState(paths.state).openWalks.find((open) => open.list === LedgerList.Likes);
    const { requests } = readState(paths.state);
    expect(requests.filter((request) => request.purpose === walk?.id)).toHaveLength(600);
    expect(twitter.requests).toHaveLength(requests.length);
    // Its 600 requests each write the state file: more than the default 5 s on a busy machine.
  }, 60_000);

  it("reads the head again before it goes on with a re-read an earlier run left", async () => {
    await sync();
    clock.advance(8 * DAY_MS);
    // One old save is gone. Two new ones arrive during the descent, so the re-read takes two
    // pages, and the run stops after the first.
    const readded = tid(19);
    const rest = BOOKMARKS.filter((id) => id !== readded);
    bookmarks = rest;
    index.settle(NEWER);
    const original = twitter.fetch;
    const afterAnswer = (act: (operation: string | undefined) => void): void => {
      twitter.fetch = Object.assign(
        async (...args: Parameters<typeof fetch>): Promise<Response> => {
          const response = await original(...args);
          act(twitter.requests.at(-1)?.operation);
          return response;
        },
        { preconnect: (): void => undefined },
      );
    };
    const descended = (): number =>
      readState(paths.state).openWalks.find((walk) => walk.kind === WalkKind.Full)?.pages.length ??
      0;
    afterAnswer(() => {
      bookmarks = descended() >= 4 ? [...NEWER, ...rest] : bookmarks;
      stopping = descended() >= 5;
    });
    expect((await sync()).report.detail).toBe("stopped by a signal");
    const [open] = readState(paths.state).openWalks;
    expect(cursorsOf(open?.id ?? "").at(-1)).toBeNull();

    // The old save is added back once the next run has read the head and before it goes on.
    stopping = false;
    clock.advance(DAY_MS);
    afterAnswer((operation) => {
      bookmarks = operation === "Likes" ? [readded, ...NEWER, ...rest] : bookmarks;
    });
    const resumed = await report();
    expect(resumed.walks).toContainEqual({ id: open?.id ?? "", ended: WalkEnd.ListEnd });
    expect(entry(LedgerList.Bookmarks, readded)?.status).toBe(SaveStatus.Present);
    expect(resumed.removed?.bookmarks).toBe(0);
  });

  it("confirms no removal with a head read that ran while the walk was open", async () => {
    // The ledger holds the last save; Twitter's list now ends above it, in every walk.
    await sync();
    clock.advance(8 * DAY_MS);
    bookmarks = BOOKMARKS.slice(0, -1);
    const before = twitter.requests.length;
    const original = twitter.fetch;
    twitter.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const response = await original(...args);
        const open = readState(paths.state).openWalks.some((walk) => walk.kind === WalkKind.Full);
        stopping = open && twitter.requests.length - before > 8;
        return response;
      },
      { preconnect: (): void => undefined },
    );
    await sync();
    const [open] = readState(paths.state).openWalks;
    expect(open).toMatchObject({ list: LedgerList.Bookmarks, kind: WalkKind.Full });

    // Between the two halves of the walk, a head read also reaches the end and misses it.
    const { id = "", pages = [], startedAt = "" } = open ?? {};
    const file = ledgerWalksFile(paths.root, LedgerList.Bookmarks);
    const earlier = {
      id: "invented-first",
      kind: WalkKind.Head,
      pages,
      ended: WalkEnd.ListEnd,
      startedAt: "2026-01-01T00:00:00.000Z",
      closedAt: "2026-01-01T01:00:00.000Z",
      unconfirmed: [],
    };
    const between = {
      id: "invented-head",
      kind: WalkKind.Head,
      pages,
      ended: WalkEnd.ListEnd,
      startedAt: new Date(Date.parse(startedAt) + 1000).toISOString(),
      closedAt: new Date(Date.parse(startedAt) + 2000).toISOString(),
      unconfirmed: [BOOKMARKS.at(-1)],
    };
    const kept = readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .filter((line) => !line.includes(WalkEnd.ListEnd));
    writeFileSync(file, [...kept, JSON.stringify(earlier), JSON.stringify(between), ""].join("\n"));
    stopping = false;
    twitter.fetch = original;
    await sync();
    const closed = readLedgerWalks(paths.root, LedgerList.Bookmarks).find((walk) => walk.id === id);
    expect(closed?.ended).toBe(WalkEnd.ListEnd);
    expect(entry(LedgerList.Bookmarks, BOOKMARKS.at(-1) ?? "")?.status).toBe(SaveStatus.Present);
  });

  it("gives up on a head whose bad pages lead back to each other", async () => {
    const bad = (bottom: string) => ({
      body: pageBody(LedgerList.Bookmarks, { ids: [tid(11)], bottom, brokenEntry: true }),
    });
    const healthy = serve();
    twitter = new FakeTwitter().route((url) =>
      url.pathname.endsWith("/Bookmarks")
        ? bad(requestCursor(url) === "a" ? "b" : "a")
        : healthy.answer(url),
    );
    const result = await report();
    expect(result.outcome).toBe(SyncOutcome.Error);
    // Three tries of the head and of five pages past it; the weekly walk waits for a readable head.
    expect(twitter.count("Bookmarks")).toBe(18);
    expect(result.added?.likes).toBe(3);
  });

  it("charges a tweet no failed try when the embed endpoint's own check failed", async () => {
    index.held.set(tid(11), {
      ...NO_FACTS,
      content: TweetContent.LoggedIn,
      conversationAt: "2026-02-01T00:00:00.000Z",
      inReplyTo: tid(90),
    });
    embed.answers.set("20", { status: 404, body: "" });
    await sync();
    expect(embed.asked).toEqual(["20"]);
    expect(readState(paths.state).attempts).toEqual({});
  });

  it("writes nothing once another run has taken the store", async () => {
    const original = twitter.fetch;
    twitter.fetch = Object.assign(
      async (...args: Parameters<typeof fetch>): Promise<Response> => {
        const response = await original(...args);
        writeFileSync(paths.lock, JSON.stringify({ pid: process.pid, token: "another run" }));
        return response;
      },
      { preconnect: (): void => undefined },
    );
    const result = await sync();
    expect(result.exitCode).toBe(1);
    expect(result.report.detail).toContain("another process took the store's lock");
    expect(twitter.requests).toHaveLength(1);
    expect(readState(paths.state)).toMatchObject({ openWalks: [], attempts: {} });
    expect(readState(paths.state).lastRun).toBeUndefined();
    expect(existsSync(paths.account)).toBe(false);
    expect(index.updates).toBe(0);
    expect(existsSync(paths.lock)).toBe(true);
  });

  it("reports an unread head as an error even when the cap is spent afterwards", async () => {
    const healthy = serve();
    twitter = new FakeTwitter().route((url) =>
      url.pathname.endsWith("/Bookmarks") ? { status: 500, body: "" } : healthy.answer(url),
    );
    settings = { ...settings, dailyRequests: 6 };
    const result = await report();
    expect(result.outcome).toBe(SyncOutcome.Error);
    expect(result.detail).toContain("the head of bookmarks could not be read");
    expect(result.detail).toContain("6 requests sent");
  });

  it("proves nothing from a list whose page stays partly unreadable", async () => {
    await sync();
    bookmarks = BOOKMARKS.filter((id) => id !== tid(12));
    const broken = pageBody(LedgerList.Bookmarks, {
      ids: [tid(11)],
      bottom: "bookmarks-cursor-2",
      errors: [{ message: "invented partial failure" }],
    });
    twitter = new FakeTwitter()
      .account()
      .route((url) =>
        url.pathname.endsWith("/Bookmarks") && !url.search.includes("cursor")
          ? { body: broken }
          : undefined,
      )
      .list(LedgerList.Bookmarks, pagesOf(LedgerList.Bookmarks, bookmarks, { ranks: RANKS }))
      .list(LedgerList.Likes, pagesOf(LedgerList.Likes, LIKES));
    clock.advance(DAY_MS);
    const result = await report();

    expect(result.removed?.bookmarks).toBe(0);
    expect(result.walks?.find((walk) => walk.id.startsWith("bookmarks"))?.ended).toBe(WalkEnd.Gap);
    expect(entry(LedgerList.Bookmarks, tid(12))?.status).toBe(SaveStatus.Present);
  });
});
