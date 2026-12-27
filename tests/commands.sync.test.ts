import { describe, expect, it } from "bun:test";
import { createProgram, KNOWN_COMMANDS } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import { parseSyncForm, SyncForm } from "../src/commands/sync.js";
import { exitCodeOf, SyncOutcome } from "../src/lib/sync/outcome.js";
import { tid } from "./sync-fixtures.js";

describe("bird sync's forms", () => {
  it.each([
    ["no arguments", undefined, {}, { ok: true, form: SyncForm.Run }],
    ["a tweet id", tid(1), {}, { ok: true, form: SyncForm.Tweet, tweetId: tid(1) }],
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

    for (const flag of ["--status", "--dry-run", "--rebuild", "--resume"]) {
      expect(help).toContain(flag);
    }
    expect(help.replaceAll(/\s+/g, " ")).toContain("an agent must never run it");
    expect(help).toContain("complete 0, error 1, budget 3, busy 4, halted 5, dry_run 6");
  });
});

describe("the test suite", () => {
  // The live tests, run with BIRD_LIVE=1, are the only ones that may.
  it.skipIf(process.env["BIRD_LIVE"] === "1")("can't reach the network", async () => {
    await expect(fetch("https://example.com/")).rejects.toThrow("a test reached for the network");
  });
});
