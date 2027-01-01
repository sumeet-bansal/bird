import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { createProgram, KNOWN_COMMANDS } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import { parseSyncForm, SyncForm } from "../src/commands/sync.js";
import { useStoreDir } from "../src/lib/store/location.js";
import { exitCodeOf, SyncOutcome } from "../src/lib/sync/outcome.js";
import { tempStore, tid } from "./sync-fixtures.js";
import { asFetch, validCookies } from "./twitter-client-fixtures.js";

describe("bird sync's forms", () => {
  it.each([
    ["no arguments", undefined, {}, { ok: true, form: SyncForm.Run }],
    ["a tweet id", tid(1), {}, { ok: true, form: SyncForm.Tweet, tweetId: tid(1) }],
    ["timelines", "timelines", {}, { ok: true, form: SyncForm.Timelines }],
    ["grok", "grok", {}, { ok: true, form: SyncForm.Grok }],
    ["--status", undefined, { status: true }, { ok: true, form: SyncForm.Status }],
    ["--dry-run", undefined, { dryRun: true }, { ok: true, form: SyncForm.DryRun }],
    ["--rebuild", undefined, { rebuild: true }, { ok: true, form: SyncForm.Rebuild }],
    ["--resume", undefined, { resume: true }, { ok: true, form: SyncForm.Resume }],
  ])("%s", (_name, tweet, flags, expected) => {
    expect(parseSyncForm(tweet, flags)).toMatchObject(expected);
  });

  it.each([
    ["two flags", undefined, { status: true, resume: true }],
    ["a flag with a tweet", tid(1), { dryRun: true }],
    ["a flag with timelines", "timelines", { status: true }],
    ["something that is no tweet id", "not-a-tweet", {}],
  ])("refuses %s", (_name, tweet, flags) => {
    expect(parseSyncForm(tweet, flags).ok).toBe(false);
  });

  it("gives every outcome its own exit code, and only complete exits zero", () => {
    const codes = Object.values(SyncOutcome).map(exitCodeOf);
    expect(new Set(codes).size).toBe(codes.length);
    expect(Object.values(SyncOutcome).filter((outcome) => exitCodeOf(outcome) === 0)).toEqual([
      SyncOutcome.Complete,
    ]);
  });

  it("is a known command whose help tells an agent never to run --resume", () => {
    expect(KNOWN_COMMANDS.has("sync")).toBe(true);
    const program = createProgram(createCliContext([]));
    const command = program.commands.find((candidate) => candidate.name() === "sync");
    let help = "";
    command?.configureOutput({
      writeOut: (text) => {
        help += text;
      },
    });
    command?.outputHelp();

    for (const flag of ["--status", "--dry-run", "--rebuild", "--resume", "timelines"]) {
      expect(help).toContain(flag);
    }
    expect(help.replaceAll(/\s+/g, " ")).toContain("an agent must never run it");
    expect(help).toContain("complete 0, error 1, budget 3, busy 4, halted 5, dry_run 6");
  });
});

describe("bird sync with BIRD_ARCHIVE_DIR set", () => {
  let root: string;

  /** Runs the command and returns what it printed and exited with. */
  const run = async (argv: string[]): Promise<{ printed: string; credentials: number }> => {
    const credentials = mock(async () => {
      throw new Error("credentials were asked for");
    });
    const env = { HOME: path.join(root, "home"), BIRD_ARCHIVE_DIR: path.join(root, "elsewhere") };
    const program = createProgram(createCliContext([], env, credentials));
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    const exit = argv.includes("--status") ? "exit 0" : "exit 1";
    await expect(program.parseAsync(["node", "bird", "sync", ...argv])).rejects.toThrow(exit);
    return { printed: String(log.mock.calls[0]?.[0]), credentials: credentials.mock.calls.length };
  };

  beforeEach(() => {
    root = tempStore();
    useStoreDir(path.join(root, "store"));
  });

  afterEach(() => {
    mock.restore();
    useStoreDir(null);
    rmSync(root, { recursive: true, force: true });
  });

  it.each([[[]], [[tid(1)]], [["--rebuild"]], [["--resume"]], [["timelines"]], [["grok"]]])(
    "refuses to write the store: %p",
    async (argv) => {
      const { printed, credentials } = await run(argv);
      expect(JSON.parse(printed)).toMatchObject({ outcome: SyncOutcome.Error });
      expect(printed).toContain("BIRD_ARCHIVE_DIR");
      expect(credentials).toBe(0);
      expect(readdirSync(root)).toEqual([]);
    },
  );

  it("still prints the store's status", async () => {
    const { printed } = await run(["--status"]);
    expect(JSON.parse(printed)).toMatchObject({ store: path.join(root, "store") });
  });
});

describe("bird sync timelines without an answer", () => {
  it.each([
    [[], 30_000],
    [["--timeout", "7000"], 7000],
  ])("given %p, waits %p ms for one and lets the lock go", async (options, expected) => {
    const root = tempStore();
    const realFetch = globalThis.fetch;
    mkdirSync(path.join(root, ".config", "bird"), { recursive: true });
    writeFileSync(
      path.join(root, ".config", "bird", "config.json5"),
      "{ sync: { timelines: true } }",
    );
    useStoreDir(path.join(root, "store"));
    globalThis.fetch = asFetch(async () => {
      throw new Error("no answer");
    });
    const timers = spyOn(globalThis, "setTimeout");
    const log = spyOn(console, "log").mockImplementation(() => undefined);
    spyOn(console, "error").mockImplementation(() => undefined);
    spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      const ctx = createCliContext([], { HOME: root }, async () => ({
        cookies: validCookies,
        warnings: [],
      }));
      const argv = ["node", "bird", ...options, "sync", "timelines"];
      await expect(createProgram(ctx).parseAsync(argv)).rejects.toThrow("exit 1");
      expect(timers.mock.calls.map(([, ms]) => ms)).toContain(expected);
      expect(JSON.parse(String(log.mock.calls[0]?.[0]))).toMatchObject({
        outcome: "error",
        sent: 1,
      });
      expect(readdirSync(path.join(root, "store"))).not.toContain("timelines.lock");
    } finally {
      mock.restore();
      globalThis.fetch = realFetch;
      useStoreDir(null);
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("the test suite", () => {
  // The live tests, run with BIRD_LIVE=1, are the only ones that may.
  it.skipIf(process.env["BIRD_LIVE"] === "1")("can't reach the network", async () => {
    await expect(fetch("https://example.com/")).rejects.toThrow("a test reached for the network");
  });
});
