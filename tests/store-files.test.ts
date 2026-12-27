import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "../src/cli/config.js";
import { writeFileDurable } from "../src/lib/store/files.js";
import { resolveStoreDir } from "../src/lib/store/location.js";
import { WriterLock } from "../src/lib/sync/lock.js";

describe("the store's files", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bird-files-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("never writes over a file it was to create, and leaves no other file behind", () => {
    const file = path.join(dir, "held");
    writeFileDurable(file, "first", { exclusive: true });
    expect(() => writeFileDurable(file, "second", { exclusive: true })).toThrow("EEXIST");
    expect(readFileSync(file, "utf8")).toBe("first");
    writeFileDurable(file, "third");
    expect(readFileSync(file, "utf8")).toBe("third");
    expect(readdirSync(dir)).toEqual(["held"]);
  });

  it("gives the lock of a dead run to one process, and leaves a live one alone", () => {
    const file = path.join(dir, "sync.lock");
    writeFileSync(file, JSON.stringify({ pid: 2 ** 22 + 12345, token: "dead" }));
    const lock = WriterLock.acquire(file);
    expect(lock?.isHeld()).toBe(true);
    expect(WriterLock.acquire(file)).toBeUndefined();
    expect(readdirSync(dir)).toEqual(["sync.lock"]);
    lock?.release();
    expect(readdirSync(dir)).toEqual([]);
  });

  it("keeps a lower request cap beside a mistyped cadence", () => {
    mkdirSync(path.join(dir, ".config", "bird"), { recursive: true });
    writeFileSync(
      path.join(dir, ".config", "bird", "config.json5"),
      '{ sync: { dailyRequests: 100, bookmarksWalkDays: "weekly" } }',
    );
    expect(loadConfig(dir, () => undefined).sync).toEqual({ dailyRequests: 100 });
  });

  it.each([
    [undefined, "/home/invented/.local/share/bird"],
    ["~/store", "/home/invented/store"],
    ["store", "/home/invented/store"],
    ["/elsewhere/store", "/elsewhere/store"],
  ])("finds the store %p names from any working directory", (configured, root) => {
    expect(resolveStoreDir({ configured, home: "/home/invented" })).toBe(root);
  });
});
