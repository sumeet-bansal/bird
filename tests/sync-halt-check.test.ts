import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { range } from "es-toolkit";
import { runSync, SyncForm, type SyncResult } from "../src/commands/sync.js";
import { ACCOUNT_CHECK_URL } from "../src/lib/account-check.js";
import { clearHalt, HaltReason, readHalt, useHaltChecks } from "../src/lib/halt.js";
import { HomePage, type ReadIntervals } from "../src/lib/home-page.js";
import { listArchiveDay } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths } from "../src/lib/store/location.js";
import { readTimelineReads } from "../src/lib/store/timelines.js";
import { withIndexCopy } from "../src/lib/sync/index-port.js";
import { DEFAULT_SYNC_SETTINGS } from "../src/lib/sync/run.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  FakeClock,
  FakeEmbed,
  FakeIndex,
  FakeTwitter,
  homeBody,
  requestCursor,
  tempStore,
  tid,
} from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

type Answer = { status?: number; body: string };
type ApiError = { code: number; message: string };
const LOCK = { code: 326, message: "invented lock" };
const REJECTED = { code: 32, message: "invented sign-in failure" };

const errorsOnly = (...errors: ApiError[]): Answer => ({ body: JSON.stringify({ errors }) });
/** A page that shows tweets and carries `errors` beside them, as For You does during a lock. */
const tweetsBeside = (...errors: ApiError[]): Answer => ({
  body: JSON.stringify({ ...JSON.parse(homeBody([tid(1), tid(2)], "page-1")), errors }),
});
const failedToConnect = (): never => {
  throw Object.assign(new TypeError("invented: no address"), { code: "ENOTFOUND" });
};

describe("the check bird sync timelines makes after a lock", () => {
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let twitter: FakeTwitter;
  let intervals: ReadIntervals | undefined;
  let accountLimit: number;
  let locked: boolean;
  /** What For You's first page answers in place of what the lock decides. */
  let check: (() => Answer | "no response") | undefined;
  /** When the lock was met. */
  let since: number;

  const run = async (form: SyncForm = SyncForm.Timelines): Promise<SyncResult> =>
    runSync(
      {
        form,
        root,
        settings: {
          ...DEFAULT_SYNC_SETTINGS,
          accountDailyRequests: accountLimit,
          timelines: intervals,
        },
      },
      {
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0,
        stopRequested: () => false,
        embedClient: new FakeEmbed(),
        index: () => new FakeIndex(),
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
  const detailOf = (result: SyncResult): string =>
    "status" in result ? "" : (result.report.detail ?? "");
  const nextCheck = async (): Promise<string | null | undefined> => {
    const result = await run(SyncForm.Status);
    return "status" in result ? result.status.halt?.nextCheckAt : undefined;
  };
  const isoAt = (minutes: number): string => new Date(since + minutes * MINUTE).toISOString();
  /** Moves the clock to `minutes` after the lock was met. */
  const at = (minutes: number): void =>
    clock.advance(since + minutes * MINUTE - clock.now().getTime());
  const sent = (): string[] => twitter.requests.map((request) => request.operation);

  beforeEach(async () => {
    root = tempStore();
    paths = storePaths(root);
    clock = new FakeClock();
    intervals = { [HomePage.ForYou]: 5, [HomePage.Following]: 30 };
    accountLimit = 5500;
    useHaltChecks(true);
    spyOn(console, "error").mockImplementation(() => undefined);
    locked = false;
    check = undefined;
    twitter = new FakeTwitter()
      .route((url) => (locked && url.href === ACCOUNT_CHECK_URL ? errorsOnly(LOCK) : undefined))
      .account()
      .route((url) => {
        const cursor = requestCursor(url);
        if (url.pathname.endsWith("/HomeTimeline")) {
          if (cursor === null && check) {
            return check();
          }
          const depth = Number(cursor?.slice("page-".length) ?? 0);
          return locked
            ? tweetsBeside(LOCK)
            : { body: homeBody([tid(10 + depth)], `page-${depth + 1}`) };
        }
        if (url.pathname.endsWith("/HomeLatestTimeline")) {
          return locked ? errorsOnly(LOCK) : { body: homeBody([tid(20)]) };
        }
        return undefined;
      });
    // One healthy read of both pages, then a read that meets the lock.
    expect((await run()).exitCode).toBe(0);
    clock.advance(30 * MINUTE);
    locked = true;
    expect((await run()).exitCode).toBe(5);
    since = Date.parse(readHalt(root)?.since ?? "");
    twitter.requests.length = 0;
  });

  afterEach(() => {
    mock.restore();
    useHaltChecks(false);
    rmSync(root, { recursive: true, force: true });
  });

  it("costs a day-long lock eight requests, though For You answers each with tweets", async () => {
    const expected = [30, 90, 210, 450, 690, 930, 1170, 1410, 1650];
    const made: number[] = [];
    const archived = listArchiveDay(paths.archive, clock.now()).length;
    const day = clock.now();
    // A start every five minutes for a day, with a `bird sync` before each, which never checks.
    for (const start of range(1, 289)) {
      at(start * 5);
      const before = twitter.requests.length;
      expect((await run(SyncForm.Run)).exitCode).toBe(5);
      expect(twitter.requests).toHaveLength(before);
      const result = await run();
      const next = isoAt(expected.find((minutes) => minutes > start * 5) ?? 0);
      expect([result.exitCode, detailOf(result)]).toEqual([5, expect.stringContaining(next)]);
      expect(await nextCheck()).toBe(next);
      made.push(...range(twitter.requests.length - before).map(() => start * 5));
    }
    expect(made).toEqual(expected.slice(0, -1));
    expect(sent()).toEqual(made.map(() => "HomeTimeline"));
    expect(readHalt(root)).toMatchObject({ since: isoAt(0), checks: { made: 8 } });
    // Each refused page is archived and recorded as a failed read, like any other.
    const days = [day, clock.now()].flatMap((date) => listArchiveDay(paths.archive, date));
    expect(days).toHaveLength(archived + 8);
    expect(readTimelineReads(paths, HomePage.ForYou).at(-1)).toMatchObject({
      result: "failed",
      cause: "invented lock",
      answered: true,
    });
  });

  it("clears a lock that ended between checks, and reads on from the page it asked for", async () => {
    // For You isn't due by its own interval; the check is a read of it all the same.
    intervals = { [HomePage.ForYou]: 1440, [HomePage.Following]: 30 };
    for (const minutes of [30, 90]) {
      at(minutes);
      expect((await run()).exitCode).toBe(5);
    }
    locked = false;
    at(205);
    expect((await run()).exitCode).toBe(5);
    twitter.requests.length = 0;

    at(210);
    expect((await run()).exitCode).toBe(0);
    expect(readHalt(root)).toBeUndefined();
    expect(sent()).toEqual(["HomeTimeline", "HomeTimeline", "HomeTimeline", "HomeLatestTimeline"]);
    expect(twitter.requests.map(({ url }) => requestCursor(url))).toEqual([
      null,
      "page-1",
      "page-2",
      null,
    ]);
    const read = readTimelineReads(paths, HomePage.ForYou).at(-1);
    expect(read).toMatchObject({ result: "finished", responses: { length: 3 } });

    // A later lock starts the schedule over.
    locked = true;
    clock.advance(30 * MINUTE);
    expect((await run()).exitCode).toBe(5);
    since = Date.parse(readHalt(root)?.since ?? "");
    expect(await nextCheck()).toBe(isoAt(30));
  });

  it.each<[string, () => Answer | "no response"]>([
    ["tweets beside a lock", () => tweetsBeside(LOCK)],
    ["tweets beside any other error", () => tweetsBeside({ code: 131, message: "invented" })],
    ["a page with no tweets", () => ({ body: homeBody([]) })],
    ["an answer that isn't a page", () => ({ status: 503, body: "" })],
    ["a query ID Twitter no longer knows", () => ({ status: 404, body: "" })],
    ["no answer to a request that may have arrived", () => "no response"],
  ])("leaves the halt on %s, after one request, and moves on", async (_name, answer) => {
    locked = false;
    let counted: number | undefined;
    check = () => {
      // Counted as it is sent, so a run that dies here has made its check.
      counted = readHalt(root)?.checks?.made;
      return answer();
    };
    at(30);
    expect((await run()).exitCode).toBe(5);
    expect(counted).toBe(1);
    expect(sent()).toEqual(["HomeTimeline"]);
    expect(await nextCheck()).toBe(isoAt(90));
  });

  it("doesn't count a check that never left the machine, or that a limit held back", async () => {
    check = failedToConnect;
    at(30);
    expect((await run()).exitCode).toBe(5);
    expect(await nextCheck()).toBe(isoAt(30));

    accountLimit = 0;
    at(35);
    expect((await run()).exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(1);
    expect(await nextCheck()).toBe(isoAt(30));

    accountLimit = 5500;
    check = undefined;
    at(40);
    expect((await run()).exitCode).toBe(5);
    expect(await nextCheck()).toBe(isoAt(100));
  });

  it.each([
    ["a rejected session", () => errorsOnly(REJECTED)],
    ["a rejected session beside a lock and tweets", () => tweetsBeside(LOCK, REJECTED)],
  ])("leaves the halt to a person on %s", async (_name, answer) => {
    check = answer;
    at(30);
    const result = await run();
    expect(result.exitCode).toBe(5);
    expect(detailOf(result)).toContain("Only a person can clear it");
    expect(readHalt(root)?.reason).toBe(HaltReason.Auth);
    expect(await nextCheck()).toBeNull();

    check = undefined;
    locked = false;
    clock.advance(24 * HOUR);
    expect((await run()).exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(1);
    expect((await run(SyncForm.Resume)).exitCode).toBe(0);
    expect((await run()).exitCode).toBe(0);
  });

  it("makes one check after a sleep, and counts the next wait from it", async () => {
    at(10 * 60);
    await run();
    clock.advance(5 * MINUTE);
    await run();
    expect(sent()).toEqual(["HomeTimeline"]);
    expect(await nextCheck()).toBe(isoAt(11 * 60));
  });

  it("lets a person resume in between, whose failed check moves nothing", async () => {
    at(30);
    await run();
    at(60);
    expect((await run(SyncForm.Resume)).exitCode).toBe(5);
    expect(await nextCheck()).toBe(isoAt(90));

    locked = false;
    expect((await run(SyncForm.Resume)).exitCode).toBe(0);
    expect(readHalt(root)).toBeUndefined();
    twitter.requests.length = 0;
    clock.advance(5 * MINUTE);
    expect((await run()).exitCode).toBe(0);
    expect(twitter.count("HomeTimeline")).toBe(3);
  });

  it("doesn't bring back a halt a person cleared while the check was on its way", async () => {
    check = () => {
      clearHalt(root);
      return failedToConnect();
    };
    at(30);
    await run();
    expect(readHalt(root)).toBeUndefined();
  });

  it("is never made for a halt that can't be read", async () => {
    writeFileSync(paths.halt, "{");
    clock.advance(24 * HOUR);
    expect((await run()).exitCode).toBe(5);
    expect(twitter.requests).toEqual([]);
  });

  it("leaves a lock to a person on a machine that doesn't sync timelines, and says so", async () => {
    intervals = undefined;
    useHaltChecks(false);
    clock.advance(24 * HOUR);
    const result = await run(SyncForm.Run);
    expect(result.exitCode).toBe(5);
    expect(detailOf(result)).toContain("Only a person can clear it");
    expect(await nextCheck()).toBeNull();
    expect(twitter.requests).toEqual([]);
  });
});
