import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { createProgram } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import { runSync, SyncForm, type SyncResult } from "../src/commands/sync.js";
import { clearHalt, HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { HomePage } from "../src/lib/home-page.js";
import { listArchiveDay } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths, useStoreDir } from "../src/lib/store/location.js";
import { readRequestDay } from "../src/lib/store/request-record.js";
import { withIndexCopy } from "../src/lib/sync/index-port.js";
import { LedgerList } from "../src/lib/store/ledger-schema.js";
import { DEFAULT_SYNC_SETTINGS } from "../src/lib/sync/run.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  FakeEmbed,
  FakeIndex,
  FakeTwitter,
  noGrok,
  homeBody,
  pagesOf,
  tempStore,
  tid,
} from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

const MINUTE = 60_000;
/** When the lock was met. */
const SINCE = Date.parse("2026-03-01T12:00:00.000Z");

type Answer = { status?: number; body: string };
type ApiError = { code: number; message: string };
const LOCK = { code: 326, message: "invented lock" };
const REJECTED = { code: 32, message: "invented sign-in failure" };

/** A page that shows tweets and carries `errors` beside them, as For You does during a lock. */
const tweetsBeside = (...errors: ApiError[]): Answer => ({
  body: JSON.stringify({ ...JSON.parse(homeBody([tid(1), tid(2)])), errors }),
});
const neverLeft = (): never => {
  throw Object.assign(new TypeError("invented: no address"), { code: "ENOTFOUND" });
};

describe("a lock, when bird is used", () => {
  let root: string;
  let paths: StorePaths;
  let twitter: FakeTwitter;
  let accountLimit: number;
  let credentials: number;
  /** What happens while the credentials are read. */
  let meanwhile: () => void;
  let errors: string[];
  /** What For You answers. */
  let forYou: () => Answer | "no response";

  const isoAt = (minutes: number): string => new Date(SINCE + minutes * MINUTE).toISOString();
  /** Moves the clock to `minutes` after the lock was met. */
  const at = (minutes: number): void => {
    setSystemTime(new Date(SINCE + minutes * MINUTE));
  };
  const sent = (): string[] => twitter.requests.map((request) => request.operation);
  const halt = (reason: HaltReason): void =>
    setHalt(root, { since: isoAt(0), reason, status: 200, operation: "Likes", detail: "" });

  /** Runs `bird <argv>` through the whole program and returns its exit code. */
  const bird = async (...argv: string[]): Promise<number> => {
    const ctx = createCliContext([], { HOME: root }, async () => {
      credentials += 1;
      meanwhile();
      return { cookies: validCookies, warnings: [] };
    });
    try {
      await createProgram(ctx).parseAsync(["node", "bird", ...argv]);
      return 0;
    } catch (error) {
      const code = /^exit (\d+)$/.exec(error instanceof Error ? error.message : "")?.[1];
      if (code === undefined) {
        throw error;
      }
      return Number(code);
    }
  };
  const like = (): Promise<number> => bird("like", tid(1));

  const sync = (form: SyncForm): Promise<SyncResult> =>
    runSync(
      {
        form,
        root,
        settings: {
          ...DEFAULT_SYNC_SETTINGS,
          accountDailyRequests: accountLimit,
          timelines: { [HomePage.ForYou]: 5, [HomePage.Following]: 30 },
        },
      },
      {
        now: () => new Date(),
        sleep: async (ms) => {
          setSystemTime(new Date(Date.now() + ms));
        },
        random: () => 0,
        stopRequested: () => false,
        embedClient: new FakeEmbed(),
        grok: noGrok,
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
  const nextCheck = async (): Promise<string | null | undefined> => {
    const result = await sync(SyncForm.Status);
    return "status" in result ? result.status.halt?.nextCheckAt : undefined;
  };

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(root);
    useStoreDir(root);
    accountLimit = 5500;
    credentials = 0;
    meanwhile = () => undefined;
    errors = [];
    forYou = () => tweetsBeside(LOCK);
    twitter = new FakeTwitter()
      .account()
      .list(LedgerList.Bookmarks, pagesOf(LedgerList.Bookmarks, [tid(1)]))
      .list(LedgerList.Likes, pagesOf(LedgerList.Likes, [tid(2)]))
      .route((url) => {
        if (url.pathname.endsWith("/HomeTimeline")) {
          return forYou();
        }
        if (url.pathname.endsWith("/HomeLatestTimeline")) {
          return { body: homeBody([tid(20)]) };
        }
        return url.pathname.endsWith("/FavoriteTweet")
          ? { body: JSON.stringify({ data: { favorite_tweet: "Done" } }) }
          : undefined;
      });
    spyOn(globalThis, "fetch").mockImplementation(twitter.fetch);
    spyOn(console, "log").mockImplementation(() => undefined);
    spyOn(console, "error").mockImplementation((line: string) => void errors.push(line));
    spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    halt(HaltReason.Locked);
  });

  afterEach(() => {
    mock.restore();
    setSystemTime();
    useStoreDir(null);
    rmSync(root, { recursive: true, force: true });
  });

  it("is checked by the command, which goes on once when the lock is over", async () => {
    let markedAsSent: string | undefined;
    forYou = () => {
      markedAsSent = readHalt(root)?.checkedAt;
      return { body: homeBody([tid(1)]) };
    };
    at(5);
    expect(await like()).toBe(0);
    expect(markedAsSent).toBe(isoAt(5));
    expect(sent()).toEqual(["HomeTimeline", "FavoriteTweet"]);
    expect(readHalt(root)).toBeUndefined();
    const recorded = readRequestDay(paths.requests, new Date());
    expect(recorded.map(({ operation }) => operation)).toEqual(sent());
    expect(listArchiveDay(paths.archive, new Date())).toHaveLength(2);
  });

  it("is checked once in five minutes while it lasts, though For You shows tweets", async () => {
    const asked: number[] = [];
    for (const minutes of [1, 4.9, 5, 6, 9.9, 10, 60, 64, 65]) {
      at(minutes);
      const [before, credentialsBefore] = [twitter.requests.length, credentials];
      expect(await like()).toBe(5);
      const checks = twitter.requests.length - before;
      expect(credentials - credentialsBefore).toBe(checks);
      if (checks > 0) {
        asked.push(minutes);
      }
    }
    expect(asked).toEqual([5, 10, 60, 65]);
    expect(sent()).toEqual(asked.map(() => "HomeTimeline"));
    expect(readHalt(root)).toMatchObject({ since: isoAt(0), checkedAt: isoAt(65) });
    expect(errors.at(-1)).toContain(
      `The first command to use the account from ${isoAt(70)} on checks`,
    );
  });

  it.each([
    ["over", () => ({ body: homeBody([tid(1)]) }), 0, ["FavoriteTweet", "FavoriteTweet"]],
    ["still there", () => tweetsBeside(LOCK), 5, []],
  ])("gets one check from commands that start together, when it is %s", async (...row) => {
    const [, answer, exitCode, after] = row;
    forYou = answer;
    at(5);
    expect(await Promise.all([like(), like()])).toEqual([exitCode, exitCode]);
    expect(sent()).toEqual(["HomeTimeline", ...after]);
  });

  it.each<[string, () => Answer | "no response"]>([
    ["tweets beside any other error", () => tweetsBeside({ code: 131, message: "invented" })],
    ["a page with no tweets", () => ({ body: homeBody([]) })],
    ["an answer that isn't a page", () => ({ status: 503, body: "" })],
    ["a query ID Twitter no longer knows", () => ({ status: 404, body: "" })],
    ["no answer to a request that may have arrived", () => "no response"],
  ])("stands on %s, after one request", async (_name, answer) => {
    forYou = answer;
    at(5);
    expect(await like()).toBe(5);
    expect(sent()).toEqual(["HomeTimeline"]);
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Locked, since: isoAt(0) });
    expect(await nextCheck()).toBe(isoAt(10));
  });

  it("is checked again at once after a check that never left the machine", async () => {
    forYou = neverLeft;
    at(5);
    expect(await like()).toBe(5);
    expect(await nextCheck()).toBe(isoAt(5));
    forYou = () => ({ body: homeBody([tid(1)]) });
    expect(await like()).toBe(0);
  });

  it("isn't checked when the check can't be recorded", async () => {
    writeFileSync(paths.requests, "");
    at(5);
    expect(await like()).toBe(5);
    expect(twitter.requests).toEqual([]);
    expect(readHalt(root)?.since).toBe(isoAt(0));
    expect(readHalt(root)?.checkedAt).toBeUndefined();
  });

  it("gives way to a rejected session, which no command checks and a person clears", async () => {
    forYou = () => tweetsBeside(LOCK, REJECTED);
    at(5);
    expect(await like()).toBe(5);
    expect(readHalt(root)?.reason).toBe(HaltReason.Auth);
    expect(errors.at(-1)).toContain("Only a person can clear it");
    expect(await nextCheck()).toBeNull();

    forYou = () => ({ body: homeBody([tid(1)]) });
    at(24 * 60);
    expect(await like()).toBe(5);
    expect((await sync(SyncForm.Timelines)).exitCode).toBe(5);
    expect(twitter.requests).toHaveLength(1);
    expect((await sync(SyncForm.Resume)).exitCode).toBe(0);
    expect(await like()).toBe(0);
  });

  it("isn't checked when a rejected session replaces it before the check is sent", async () => {
    meanwhile = () => halt(HaltReason.Auth);
    at(5);
    expect(await like()).toBe(5);
    expect(twitter.requests).toEqual([]);
    expect(readHalt(root)?.reason).toBe(HaltReason.Auth);
  });

  it.each([
    [SyncForm.Timelines, "HomeLatestTimeline"],
    [SyncForm.Run, "Bookmarks"],
  ])("is checked by bird sync (%s) under the same cooldown, and goes on", async (form, own) => {
    at(5);
    expect(await like()).toBe(5);
    at(9);
    expect((await sync(form)).exitCode).toBe(5);
    expect(sent()).toEqual(["HomeTimeline"]);

    forYou = () => ({ body: homeBody([tid(1)]) });
    at(10);
    accountLimit = 1;
    expect((await sync(form)).exitCode).toBe(5);
    expect(sent()).toEqual(["HomeTimeline"]);

    accountLimit = 5500;
    expect((await sync(form)).exitCode).toBe(0);
    expect(twitter.count(own)).toBeGreaterThan(0);
    expect(readHalt(root)).toBeUndefined();
  });

  it("isn't brought back when a person cleared it while the check was on its way", async () => {
    forYou = () => {
      clearHalt(root);
      return neverLeft();
    };
    at(5);
    expect(await like()).toBe(0);
    expect(readHalt(root)).toBeUndefined();
  });

  it("is never checked when the halt can't be read", async () => {
    writeFileSync(paths.halt, "{");
    at(24 * 60);
    expect(await like()).toBe(5);
    expect(twitter.requests).toEqual([]);
  });
});
