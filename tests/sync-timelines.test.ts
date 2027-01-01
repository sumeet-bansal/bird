import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { countBy, range } from "es-toolkit";
import { runSync, SyncForm, type SyncReport } from "../src/commands/sync.js";
import { HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { HomePage } from "../src/lib/home-page.js";
import { readArchiveEntry } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths } from "../src/lib/store/location.js";
import { recordRequest } from "../src/lib/store/request-record.js";
import { ReadResult, readTimelineReads } from "../src/lib/store/timelines.js";
import { withIndexCopy } from "../src/lib/sync/index-port.js";
import { readAccount } from "../src/lib/sync/ledger.js";
import { WriterLock } from "../src/lib/sync/lock.js";
import type { SyncStatus } from "../src/lib/sync/report.js";
import { DEFAULT_SYNC_SETTINGS, type SyncSettings } from "../src/lib/sync/run.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  ACCOUNT,
  FakeClock,
  FakeEmbed,
  FakeIndex,
  FakeTwitter,
  noGrok,
  homeBody,
  type HomeEntry,
  requestCursor,
  tempStore,
  tid,
} from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

/** `bird sync timelines` whole: the real client, gate and store, over a stand-in for Twitter. */

const MINUTE = 60 * 1000;
const LOCKED = JSON.stringify({
  errors: [{ code: 326, message: "This account is temporarily locked. (invented wording)" }],
});

type Answer = { status?: number; body: string; headers?: Record<string, string> };

/** The pages of one timeline, top first, each but the last with a cursor to the next. */
function timeline(pages: readonly (readonly HomeEntry[])[]): Answer[] {
  return pages.map((entries, index) => ({
    body: homeBody(entries, index + 1 < pages.length ? `page-${index + 1}` : null),
  }));
}

const tweets = (...numbers: number[]): string[] => numbers.map(tid);

describe("bird sync timelines", () => {
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let twitter: FakeTwitter;
  let settings: SyncSettings;
  let signedIn: boolean;
  /** Whether no request gets an answer. */
  let offline: boolean;
  /** How long the machine sleeps while the second page is on its way. */
  let napMinutes: number;
  /** What Twitter serves now, by operation, top page first; tests change it between runs. */
  let served: Record<"HomeTimeline" | "HomeLatestTimeline", Answer[]>;

  const invoke = (form: SyncForm) =>
    runSync(
      { form, root, settings },
      {
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0,
        stopRequested: () => false,
        embedClient: new FakeEmbed(),
        grok: noGrok,
        index: () => new FakeIndex(),
        withIndexCopy,
        reader: async (gate) =>
          signedIn
            ? new TwitterClient({
                cookies: validCookies,
                fetch: twitter.fetch,
                autoRefreshQueryIds: false,
                gate,
              })
            : undefined,
      },
    );

  const run = async (): Promise<{ exitCode: number; report: SyncReport }> => {
    const result = await invoke(SyncForm.Timelines);
    if ("status" in result) {
      throw new Error("expected an outcome, got the store's status");
    }
    return result;
  };

  const status = async (): Promise<SyncStatus> => {
    const result = await invoke(SyncForm.Status);
    if (!("status" in result)) {
      throw new Error("expected the store's status");
    }
    return result.status;
  };

  const sentSince = (from: number): Record<string, number> =>
    countBy(twitter.requests.slice(from), (request) => request.operation);

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(root);
    clock = new FakeClock();
    settings = {
      ...DEFAULT_SYNC_SETTINGS,
      timelines: { [HomePage.ForYou]: 30, [HomePage.Following]: 30 },
    };
    signedIn = true;
    offline = false;
    napMinutes = 0;
    served = {
      HomeTimeline: timeline([tweets(901, 902), tweets(903), tweets(904), tweets(905)]),
      HomeLatestTimeline: timeline([tweets(12, 11, 10), tweets(9)]),
    };
    twitter = new FakeTwitter()
      .route(() => (offline ? "no response" : undefined))
      .account()
      .route((url) => {
        const operation = url.pathname.split("/").at(-1);
        if (requestCursor(url) === "page-1") {
          clock.advance(napMinutes * MINUTE);
        }
        return operation === "HomeTimeline" || operation === "HomeLatestTimeline"
          ? served[operation][Number(requestCursor(url)?.slice("page-".length) ?? 0)]
          : undefined;
      });
    // Setting the halt says so on stderr.
    spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it("reads For You three pages deep and Following one, and records each read's responses", async () => {
    const started = clock.now().getTime();
    const first = await run();

    expect(first.exitCode).toBe(0);
    expect(first.report).toMatchObject({
      outcome: "complete",
      sent: 5,
      pages: {
        "for-you": { result: "finished", responses: 3 },
        following: { result: "finished", responses: 1 },
      },
    });
    expect(readAccount(paths)).toEqual({ userId: ACCOUNT.id, username: ACCOUNT.username });
    expect(clock.now().getTime() - started).toBeLessThan(MINUTE);
    const sentAt = readFileSync(`${paths.requests}/2026-03-01.jsonl`, "utf8")
      .trim()
      .split("\n")
      .map((line) => Date.parse(JSON.parse(line).at));
    expect(sentAt.slice(1).every((at, index) => at - (sentAt[index] ?? 0) >= 3000)).toBe(true);

    const [forYou] = readTimelineReads(paths, HomePage.ForYou);
    const names = forYou?.result === ReadResult.Finished ? forYou.responses : [];
    expect(names.map((name) => readArchiveEntry(paths.archive, name).body)).toEqual(
      served.HomeTimeline.slice(0, 3).map((answer) => answer.body),
    );

    // The account is on record, so the next run asks for the pages alone.
    clock.advance(30 * MINUTE);
    const before = twitter.requests.length;
    expect((await run()).exitCode).toBe(0);
    expect(sentSince(before)).toEqual({ HomeTimeline: 3, HomeLatestTimeline: 1 });
    expect(readTimelineReads(paths, HomePage.Following)).toHaveLength(2);
    expect(twitter.unexpected).toEqual([]);
  });

  it("records a read whose second page fails as failed, and the other page's still finishes", async () => {
    served.HomeTimeline[1] = { status: 503, body: "Over capacity" };
    const { exitCode, report } = await run();

    expect(exitCode).toBe(1);
    expect(report.pages).toEqual({
      "for-you": { result: ReadResult.Failed, cause: "HTTP 503" },
      following: { result: ReadResult.Finished, responses: 1 },
    });
    expect((await status()).timelines).toMatchObject({
      "for-you": { everyMinutes: 30, lastRead: null, lastFailure: { cause: "HTTP 503" } },
      following: { lastRead: { responses: 1 }, lastFailure: null },
    });
  });

  it.each<[string, Answer, string]>([
    [
      "errors in Twitter's words",
      { body: '{"errors":[{"message":"Dependency: no"}]}' },
      "Dependency: no",
    ],
    ["an answer that isn't JSON", { body: "<html>" }, "the answer held no timeline"],
    ["a page with only ads", { body: homeBody([{ ad: tid(5) }]) }, "the page showed no tweets"],
    [
      "a refused session no halt is set for",
      { status: 401, body: '{"errors":[{"message":"Not today"}]}' },
      "HTTP 401: Not today",
    ],
  ])("fails a read on %s", async (_name, answer, cause) => {
    served.HomeLatestTimeline[0] = answer;
    expect((await run()).report.pages?.following).toEqual({ result: ReadResult.Failed, cause });
    expect(readHalt(root)).toBeUndefined();
  });

  it("carries a rate-limit pause to the next run, for the page it was given on alone", async () => {
    const [top] = served.HomeTimeline;
    const reset = String(clock.now().getTime() / 1000 + 40 * 60);
    served.HomeTimeline[0] = { status: 429, body: "", headers: { "x-rate-limit-reset": reset } };
    expect((await run()).report.pages).toMatchObject({
      "for-you": { result: "failed", cause: "HTTP 429" },
      following: { result: "finished" },
    });

    if (top) {
      served.HomeTimeline[0] = top;
    }
    clock.advance(30 * MINUTE);
    const before = twitter.requests.length;
    const paused = await run();
    expect(sentSince(before)).toEqual({ HomeLatestTimeline: 1 });
    expect(paused.report.pages?.[HomePage.ForYou]).toMatchObject({
      cause: expect.stringMatching(
        /HomeTimeline is paused until 2026-03-01T12:41.*, after HTTP 429/,
      ),
    });

    clock.advance(30 * MINUTE);
    expect((await run()).exitCode).toBe(0);
  });

  it.each<
    [string, HomeEntry[][], { responses: number; missed?: { after: string; before: string } }]
  >([
    ["reaches the last read's newest tweet", [tweets(14, 13, 12), tweets(11)], { responses: 1 }],
    [
      "starts just above it, and the next page meets it",
      [tweets(15, 14), tweets(13, 12), tweets(11)],
      { responses: 2 },
    ],
    [
      "never meets it",
      [tweets(40, 39), tweets(38, 37), tweets(36, 35), tweets(34, 12)],
      { responses: 3, missed: { after: tid(12), before: tid(35) } },
    ],
    [
      "ends before meeting it",
      [tweets(40, 39)],
      { responses: 1, missed: { after: tid(12), before: tid(39) } },
    ],
    [
      "shows an older tweet only above a conversation's last, or in an ad",
      [[tid(20), [tid(3), tid(19)], { ad: tid(4) }], tweets(18, 12)],
      { responses: 2 },
    ],
  ])("Following: a read that %s", async (_name, pages, expected) => {
    await run();
    clock.advance(30 * MINUTE);
    served.HomeLatestTimeline = timeline(pages);
    expect((await run()).report.pages?.following).toEqual({
      result: ReadResult.Finished,
      ...expected,
    });
  });

  it("compares Following with the last finished read, past a failed one", async () => {
    await run();
    clock.advance(30 * MINUTE);
    served.HomeLatestTimeline = [{ status: 503, body: "" }];
    await run();
    clock.advance(30 * MINUTE);
    served.HomeLatestTimeline = timeline([tweets(40, 39)]);
    await run();
    expect((await status()).timelines.following.lastRead).toMatchObject({
      missed: { after: tid(12), before: tid(39) },
    });
  });

  it("reads each page at its own interval, a few minutes early or late", async () => {
    settings = { ...settings, timelines: { [HomePage.ForYou]: 10, [HomePage.Following]: 30 } };
    const read: string[] = [];
    // Started every ten minutes, the third run two minutes late and the fourth on time.
    for (const wait of [0, 10, 12, 8, 10, 10, 10]) {
      clock.advance(wait * MINUTE);
      const started = clock.now().getTime();
      const { pages } = (await run()).report;
      read.push(`${pages?.[HomePage.ForYou]?.result} ${pages?.following?.result}`);
      clock.advance(started - clock.now().getTime());
    }
    expect(read).toEqual([
      "finished finished",
      "finished early",
      "finished early",
      "finished finished",
      "finished early",
      "finished early",
      "finished finished",
    ]);
  });

  it("skips no read and adds none when a start every five minutes is off by a minute", async () => {
    settings = { ...settings, timelines: { [HomePage.ForYou]: 5, [HomePage.Following]: 30 } };
    // Seven offsets against Following's six starts, so each meets every place in its interval.
    const offsets = [1, -1, 0, -1, 1, 1, -1];
    const origin = clock.now().getTime() + 5 * MINUTE;
    const read: Record<HomePage, number[]> = { [HomePage.ForYou]: [], [HomePage.Following]: [] };
    for (const start of range(43)) {
      const startsAt = origin + (start * 5 + (offsets[start % offsets.length] ?? 0)) * MINUTE;
      clock.advance(startsAt - clock.now().getTime());
      const { pages } = (await run()).report;
      for (const page of Object.values(HomePage)) {
        if (pages?.[page]?.result === ReadResult.Finished) {
          read[page].push(start);
        }
      }
    }
    expect(read).toEqual({ [HomePage.ForYou]: range(43), [HomePage.Following]: range(0, 43, 6) });
  });

  it("tries again at once after no answer, then sends nothing before a page is due and says when", async () => {
    offline = true;
    expect((await run()).exitCode).toBe(1);
    offline = false;
    expect((await run()).exitCode).toBe(0);

    const before = twitter.requests.length;
    const { report } = await run();
    expect(report.detail).toBe("neither page is due a read yet");
    const [, read] = readTimelineReads(paths, HomePage.Following);
    expect(report.pages?.following).toEqual({
      result: "early",
      dueAt: new Date(Date.parse(read?.startedAt ?? "") + 22.5 * MINUTE).toISOString(),
    });
    expect(twitter.requests).toHaveLength(before);
  });

  it.each([[503], [404]])(
    "asks a page that keeps answering %p no more often than one that works",
    async (httpStatus) => {
      served.HomeTimeline = [{ status: httpStatus, body: "" }];
      // An hour of starts, one every five minutes.
      const start = clock.now().getTime();
      for (const minutes of range(0, 60, 5)) {
        clock.advance(start + minutes * MINUTE - clock.now().getTime());
        await run();
      }
      const results = (page: HomePage) => readTimelineReads(paths, page).map((read) => read.result);
      expect(results(HomePage.ForYou)).toEqual(Array(3).fill(ReadResult.Failed));
      expect(results(HomePage.Following)).toEqual(Array(3).fill(ReadResult.Finished));
    },
  );

  it.each<[number, NonNullable<SyncReport["pages"]>[HomePage]]>([
    [4, { result: ReadResult.Finished, responses: 3 }],
    [
      6,
      {
        result: ReadResult.Failed,
        cause: "the read took longer than 5 minutes, so its pages don't join",
      },
    ],
  ])("ends a read the machine slept %p minutes in as it should", async (minutes, expected) => {
    napMinutes = minutes;
    expect((await run()).report.pages?.[HomePage.ForYou]).toEqual(expected);
  });

  it("requests and records nothing while the halt is in force", async () => {
    setHalt(root, {
      since: "2026-03-01T11:58:00.000Z",
      reason: HaltReason.Locked,
      status: 200,
      operation: "Likes",
      detail: "temporarily locked (invented)",
    });
    const { exitCode, report } = await run();
    expect(exitCode).toBe(5);
    expect(report.detail).toContain("(locked: HTTP 200, temporarily locked (invented))");
    expect(twitter.requests).toEqual([]);
    expect(readTimelineReads(paths, HomePage.ForYou)).toEqual([]);
  });

  it("sets the halt on a lock and asks for nothing more, each page's failure giving Twitter's words", async () => {
    served.HomeTimeline[0] = { status: 403, body: LOCKED };
    const { exitCode, report } = await run();
    expect(exitCode).toBe(5);
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
    expect(twitter.count("HomeLatestTimeline")).toBe(0);
    for (const page of Object.values(HomePage)) {
      expect(report.pages?.[page]).toMatchObject({
        cause: expect.stringContaining("This account is temporarily locked."),
      });
    }
  });

  it("ends as busy while the last run is still going, and runs beside bird sync", async () => {
    const last = WriterLock.acquire(paths.timelinesLock);
    expect((await run()).exitCode).toBe(4);
    expect(twitter.requests).toEqual([]);
    last?.release();

    WriterLock.acquire(paths.lock);
    expect((await run()).exitCode).toBe(0);
  });

  it("stops at its own 1,200 requests in 24 hours, which bird sync's don't count toward", async () => {
    const request = (n: number) => ({
      id: String(n),
      at: clock.now().toISOString(),
      operation: "Likes",
      purpose: "invented",
    });
    const stateWith = (count: number): string =>
      JSON.stringify({
        version: 1,
        requests: range(count).map(request),
        embedHours: {},
        openWalks: [],
        attempts: {},
      });
    writeFileSync(paths.state, stateWith(300));
    writeFileSync(paths.timelinesState, stateWith(1196));
    clock.advance(MINUTE);
    // The account check and For You's three pages are the last four.
    const { exitCode, report } = await run();
    expect(exitCode).toBe(3);
    expect(report.pages).toMatchObject({
      "for-you": { result: "finished" },
      following: { result: "failed", cause: "1200 requests sent in the last 24 hours" },
    });
    expect((await status()).requests.timelines).toEqual({ cap: 1200, sent: 1200, left: 0 });
  });

  it("sends nothing once the whole account is at its limit", async () => {
    settings = { ...settings, accountDailyRequests: 2 };
    recordRequest(paths.requests, "SearchTimeline", clock.now());
    recordRequest(paths.requests, "SearchTimeline", clock.now());
    const { exitCode, report } = await run();
    expect(exitCode).toBe(3);
    expect(report.detail).toContain("the account made 2 logged-in requests");
    expect(twitter.requests).toEqual([]);
  });

  it("records why when there are no credentials, or the account check fails", async () => {
    signedIn = false;
    expect((await run()).report.pages?.following).toMatchObject({
      cause: "Missing required credentials",
    });
    signedIn = true;
    twitter = new FakeTwitter().route(() => ({ status: 503, body: "" }));
    expect((await run()).report.pages?.[HomePage.ForYou]).toMatchObject({
      cause: "the account check gave no clear answer (HTTP 503)",
    });
    expect(readAccount(paths)).toBeUndefined();
  });

  it("fails a read whose response can't be archived", async () => {
    await run();
    clock.advance(24 * 60 * MINUTE);
    chmodSync(paths.archive, 0o500);
    chmodSync(`${paths.archive}/2026/03`, 0o500);
    try {
      expect((await run()).report.pages).toMatchObject({
        "for-you": { cause: expect.stringContaining("could not be archived") },
        following: { result: "failed" },
      });
    } finally {
      chmodSync(paths.archive, 0o700);
      chmodSync(`${paths.archive}/2026/03`, 0o700);
    }
  });

  it("refuses on a machine whose config doesn't turn it on", async () => {
    settings = { ...DEFAULT_SYNC_SETTINGS };
    const { exitCode, report } = await run();
    expect(exitCode).toBe(1);
    expect(report.detail).toContain("`sync.timelines`");
    expect(twitter.requests).toEqual([]);
  });
});
