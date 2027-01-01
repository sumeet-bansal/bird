import { afterEach, beforeEach, describe, expect, it, mock, setSystemTime, spyOn } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { Command } from "commander";
import { createProgram } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import { registerHomeCommand } from "../src/commands/home.js";
import { HaltReason, setHalt } from "../src/lib/halt.js";
import { homeOperation, HomePage } from "../src/lib/home-page.js";
import { writeArchiveEntry } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths, useStoreDir } from "../src/lib/store/location.js";
import { appendTimelineRead, ReadResult } from "../src/lib/store/timelines.js";
import { FakeClock, homeBody, type HomeEntry, tempStore, tid } from "./sync-fixtures.js";
import { asFetch, validCookies } from "./twitter-client-fixtures.js";

const MINUTE = 60 * 1000;

describe("bird home --synced", () => {
  const realFetch = globalThis.fetch;
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let requests: number;
  let credentials: number;

  const configure = (timelines: string): void => {
    writeFileSync(
      path.join(root, ".config", "bird", "config.json5"),
      `{ sync: { timelines: ${timelines} } }`,
    );
  };

  /** A finished read of `page`, `minutesAgo` by the clock, whose responses show `pages`. */
  const readOf = (page: HomePage, minutesAgo: number, pages: readonly HomeEntry[][]): string => {
    const at = new Date(clock.now().getTime() - minutesAgo * MINUTE).toISOString();
    const responses = pages.map((entries, index) =>
      writeArchiveEntry(paths.archive, {
        archivedAt: at,
        method: "GET",
        url: `https://x.com/i/api/graphql/inventedQueryId/${homeOperation(page)}`,
        status: 200,
        rateLimit: {},
        body: homeBody(entries, index + 1 < pages.length ? `page-${index + 1}` : null),
      }),
    );
    appendTimelineRead(paths, page, { result: ReadResult.Finished, startedAt: at, at, responses });
    return at;
  };

  const failedRead = (page: HomePage, minutesAgo: number, cause: string): void => {
    const at = new Date(clock.now().getTime() - minutesAgo * MINUTE).toISOString();
    appendTimelineRead(paths, page, {
      result: ReadResult.Failed,
      startedAt: at,
      at,
      cause,
      answered: true,
    });
  };

  /** Runs `bird home`, through the whole program or the command alone with the tests' clock. */
  const home = async (
    argv: string[],
    options: { whole?: boolean; sleep?: (ms: number) => Promise<void> } = {},
  ): Promise<{ exitCode: number; out: string; err: string[] }> => {
    const ctx = createCliContext([], { HOME: root }, async () => {
      credentials += 1;
      return { cookies: validCookies, warnings: [] };
    });
    const program = options.whole ? createProgram(ctx) : new Command();
    if (!options.whole) {
      registerHomeCommand(program, ctx, { now: clock.now, sleep: options.sleep ?? clock.sleep });
    }
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    const error = spyOn(console, "error").mockImplementation(() => undefined);
    let exitCode = 0;
    const exit = spyOn(process, "exit").mockImplementation((code) => {
      exitCode = Number(code);
      throw new Error("exit");
    });
    try {
      await program.parseAsync(["node", "bird", "home", ...argv]);
    } catch (thrown) {
      if (exitCode === 0) {
        throw thrown;
      }
    }
    const result = {
      exitCode,
      out: log.mock.calls.map((call) => String(call[0])).join("\n"),
      err: error.mock.calls.map((call) => String(call[0])),
    };
    for (const spy of [log, error, exit]) {
      spy.mockRestore();
    }
    return result;
  };

  const shown = (out: string): Array<[string, number]> =>
    JSON.parse(out).map((tweet: { id: string; position: number }) => [tweet.id, tweet.position]);

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(path.join(root, "store"));
    mkdirSync(path.join(root, ".config", "bird"), { recursive: true });
    useStoreDir(paths.root);
    configure("true");
    clock = new FakeClock();
    requests = 0;
    credentials = 0;
  });

  afterEach(() => {
    mock.restore();
    setSystemTime();
    globalThis.fetch = realFetch;
    useStoreDir(null);
    rmSync(root, { recursive: true, force: true });
  });

  /** What Twitter serves `bird home` itself, page after page. */
  const serve = (pages: readonly HomeEntry[][]): void => {
    globalThis.fetch = asFetch(async () => {
      const index = requests;
      requests += 1;
      return new Response(
        homeBody(pages[index] ?? [], index + 1 < pages.length ? `page-${index + 1}` : null),
      );
    });
  };

  it("prints the whole last finished read as bird home would, with its time and each position", async () => {
    const pages = [
      [tid(9), { ad: tid(1) }, [tid(5), tid(8)]],
      [tid(8), tid(7)],
    ];
    readOf(HomePage.ForYou, 40, [[tid(3)]]);
    const at = readOf(HomePage.ForYou, 10, pages);
    failedRead(HomePage.ForYou, 1, "HTTP 503");

    const synced = await home(["--synced", "-n", "2", "--json-full"]);
    expect(synced).toMatchObject({ exitCode: 0, err: [] });
    expect([requests, credentials]).toEqual([0, 0]);

    serve(pages);
    const fetched: object[] = JSON.parse((await home(["-n", "60", "--json-full"])).out);
    expect(fetched).toHaveLength(4);
    expect(JSON.parse(synced.out)).toEqual(
      fetched.map((tweet, index) => ({ ...tweet, readAt: at, position: index + 1 })),
    );
    expect((await home(["--synced"])).out).toContain(`${at}, position 4`);
  });

  it("prints a tweet whose author limits replies, its _raw the tweet without the wrapper", async () => {
    readOf(HomePage.ForYou, 1, [[tid(3), { limited: tid(2) }]]);
    const { out } = await home(["--synced", "--json-full"]);
    expect(JSON.parse(out)[1]).toMatchObject({
      id: tid(2),
      position: 2,
      _raw: { rest_id: tid(2), legacy: expect.any(Object) },
    });
  });

  it("prints every read after --since, oldest first, a tweet once for each that showed it", async () => {
    const at = readOf(HomePage.Following, 65, [[tid(3)]]);
    readOf(HomePage.Following, 35, [[tid(5), tid(4)]]);
    readOf(HomePage.Following, 5, [[tid(6), tid(5)]]);

    const since = async (time: string) =>
      (await home(["--synced", "--following", "--since", time, "--json"])).out;
    expect(shown(await since(at))).toEqual([
      [tid(5), 1],
      [tid(4), 2],
      [tid(6), 1],
      [tid(5), 2],
    ]);
    expect(shown(await since("2026-03-01T13:59:00+02:00"))).toEqual([]);
    expect((await home(["--synced", "--following", "--json"])).out).toBe(
      await since("2026-03-01T11:30:00Z"),
    );
  });

  it("calls a read stale at one and a half of its page's own interval, and never before 15 minutes", async () => {
    readOf(HomePage.ForYou, 44, [[tid(1)]]);
    expect((await home(["--synced"])).exitCode).toBe(0);
    clock.advance(MINUTE);
    expect((await home(["--synced"])).exitCode).toBe(7);

    configure("{ forYou: 60 }");
    readOf(HomePage.Following, 45, [[tid(1)]]);
    expect((await home(["--synced"])).exitCode).toBe(0);
    expect((await home(["--synced", "--following"])).exitCode).toBe(7);

    configure("{ forYou: 5, following: 30 }");
    readOf(HomePage.ForYou, 14, [[tid(1)]]);
    expect((await home(["--synced"])).exitCode).toBe(0);
    clock.advance(MINUTE);
    expect((await home(["--synced"])).exitCode).toBe(7);
  });

  it.each([
    ["the last failure's cause", "HTTP 429: Rate limit exceeded", "failed: HTTP 429: Rate limit"],
    ["that no try is on record", undefined, "`bird sync timelines` may not be running"],
  ])("waits 45 seconds, then exits 7 with the read's age and %s", async (_name, cause, said) => {
    failedRead(HomePage.ForYou, 120, "an older failure");
    const at = readOf(HomePage.ForYou, 60, [[tid(1)]]);
    if (cause !== undefined) {
      failedRead(HomePage.ForYou, 30, cause);
    }
    const { exitCode, out, err } = await home(["--synced", "--json"]);
    expect([exitCode, out, clock.slept]).toEqual([7, "", 45_000]);
    expect(err).toEqual([expect.stringContaining(said)]);
    expect(err[0]).toContain(`the last finished For You read is 60 min old (${at})`);
    expect(err[0]).not.toContain("an older failure");
    expect([requests, credentials]).toEqual([0, 0]);
  });

  it("prints a read that finishes while it waits, and stops waiting on a halt", async () => {
    const afterTen = (then: () => void) => async (ms: number) => {
      await clock.sleep(ms);
      if (clock.slept === 10_000) {
        then();
      }
    };
    const read = await home(["--synced", "--json"], {
      sleep: afterTen(() => readOf(HomePage.ForYou, 0, [[tid(1)]])),
    });
    expect(shown(read.out)).toEqual([[tid(1), 1]]);
    expect(clock.slept).toBe(10_000);

    clock.advance(60 * MINUTE);
    clock.slept = 0;
    const halted = await home(["--synced"], { sleep: afterTen(halt) });
    expect([halted.exitCode, clock.slept]).toEqual([5, 10_000]);
  });

  const halt = (): void =>
    setHalt(paths.root, {
      since: "2026-03-01T11:58:00.000Z",
      reason: HaltReason.Locked,
      status: 200,
      operation: "Likes",
      detail: "This account is temporarily locked. (invented wording)",
    });

  it("exits 5 under the halt in one line with Twitter's words, however fresh the read is", async () => {
    readOf(HomePage.ForYou, 0, [[tid(1)]]);
    halt();
    const synced = await home(["--synced", "--json"], { whole: true });
    expect([synced.exitCode, synced.out]).toEqual([5, ""]);
    expect(synced.err).toEqual([
      expect.stringMatching(/temporarily locked\..*the last finished For You read is \d+ min old/),
    ]);

    // A record that can't be read costs the age, not the halt.
    rmSync(paths.timelines, { recursive: true });
    mkdirSync(path.join(paths.timelines, `${HomePage.ForYou}.jsonl`), { recursive: true });
    const unreadable = await home(["--synced"], { whole: true });
    expect(unreadable.exitCode).toBe(5);
    expect(unreadable.err).toEqual([expect.stringMatching(/temporarily locked\.(?!.*Meanwhile)/)]);

    configure("false");
    setSystemTime(clock.now());
    const fetching = await home(["--synced"], { whole: true });
    expect(fetching.exitCode).toBe(5);
    expect(fetching.err).toEqual([expect.stringContaining("temporarily locked.")]);
    expect([requests, credentials]).toEqual([0, 0]);
  });

  it("fetches as bird home does on a machine that isn't set to sync timelines", async () => {
    writeFileSync(path.join(root, ".config", "bird", "config.json5"), "{}");
    readOf(HomePage.ForYou, 1, [[tid(1)]]);
    serve([[tid(9), tid(8), tid(7)]]);
    const plain = await home(["-n", "2", "--json"], { whole: true });
    requests = 0;
    const synced = await home(
      ["--synced", "-n", "2", "--since", "2026-03-01T11:00:00Z", "--json"],
      { whole: true },
    );
    expect(synced).toEqual(plain);
    expect(JSON.parse(synced.out)).toHaveLength(2);
    expect(requests).toBe(1);
  });

  it.each([
    ["without --synced", ["--since", "2026-03-01T11:00:00Z"], "--since needs --synced"],
    ["without a zone", ["--synced", "--since", "2026-03-01T11:00:00"], "Invalid --since"],
    ["that is no time", ["--synced", "--since", "yesterday"], "Invalid --since"],
  ])("refuses a --since %s", async (_name, argv, said) => {
    const { exitCode, err } = await home(argv);
    expect(exitCode).toBe(1);
    expect(err).toEqual([expect.stringContaining(said)]);
    expect([requests, credentials]).toEqual([0, 0]);
  });

  it("is listed in the command's help, which is how a caller knows bird has it", () => {
    const command = createProgram(createCliContext([], { HOME: root })).commands.find(
      (candidate) => candidate.name() === "home",
    );
    expect(command?.helpInformation()).toContain("--synced");
  });
});
