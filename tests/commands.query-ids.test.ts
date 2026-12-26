import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { Command } from "commander";
import { registerQueryIdsCommand } from "../src/commands/query-ids.js";
import * as runtimeFeatures from "../src/lib/runtime-features.js";
import { runtimeQueryIds } from "../src/lib/runtime-query-ids.js";
import { TARGET_QUERY_ID_OPERATIONS } from "../src/lib/twitter-client-constants.js";
import { cliContext } from "./cli-fixtures.js";

describe("query-ids command", () => {
  let inheritedExitCode: typeof process.exitCode;
  beforeEach(() => {
    inheritedExitCode = process.exitCode;
    process.exitCode = 0;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = inheritedExitCode ?? 0;
  });

  it("refreshes every operation in TARGET_QUERY_ID_OPERATIONS on --fresh", async () => {
    const program = new Command();
    const ctx = cliContext({
      p: () => "",
    });

    const refreshSpy = vi
      .spyOn(runtimeQueryIds, "refresh")
      .mockResolvedValue({ info: null, found: [] });
    vi.spyOn(runtimeFeatures, "refreshFeatureOverridesCache").mockResolvedValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeFeatures, "getFeatureOverridesSnapshot").mockReturnValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeQueryIds, "getSnapshotInfo").mockResolvedValue(null);

    registerQueryIdsCommand(program, ctx);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await program.parseAsync(["node", "bird", "query-ids", "--fresh"]);
      expect(refreshSpy).toHaveBeenCalledWith([...TARGET_QUERY_ID_OPERATIONS], { force: true });
      expect(refreshSpy.mock.calls[0]?.[0]).toEqual(TARGET_QUERY_ID_OPERATIONS);
      expect(refreshSpy.mock.calls[0]?.[0]).toHaveLength(TARGET_QUERY_ID_OPERATIONS.length);
      // Nothing found: the command fails and says the cache is unchanged.
      expect(process.exitCode).toBe(1);
      expect(errorSpy.mock.calls.flat().join("\n")).toContain("the cache is unchanged");
    } finally {
      errorSpy.mockRestore();
      logSpy.mockRestore();
    }
  });

  it("passes the signed-in cookies to discovery and reports what it found", async () => {
    const program = new Command();
    const ctx = cliContext({
      p: () => "",
      resolveCredentialsFromOptions: async () => ({
        cookies: { authToken: "a", ct0: "c", cookieHeader: "auth_token=a; ct0=c", source: null },
        warnings: [],
      }),
    });
    const refreshSpy = vi
      .spyOn(runtimeQueryIds, "refresh")
      .mockResolvedValue({ info: null, found: ["TweetDetail"] });
    vi.spyOn(runtimeFeatures, "refreshFeatureOverridesCache").mockResolvedValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeFeatures, "getFeatureOverridesSnapshot").mockReturnValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeQueryIds, "getSnapshotInfo").mockResolvedValue(null);
    registerQueryIdsCommand(program, ctx);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await program.parseAsync(["node", "bird", "query-ids", "--fresh"]);
    expect(refreshSpy).toHaveBeenCalledWith([...TARGET_QUERY_ID_OPERATIONS], {
      force: true,
      cookieHeader: "auth_token=a; ct0=c",
    });
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      `Found 1/${TARGET_QUERY_ID_OPERATIONS.length} operations.`,
    );
    expect(process.exitCode).not.toBe(1);
  });

  it("fails without a stack trace when no bundle is reachable", async () => {
    const program = new Command();
    const ctx = cliContext({ p: () => "" });
    vi.spyOn(runtimeQueryIds, "refresh").mockRejectedValue(
      new Error("No client bundles discovered"),
    );
    vi.spyOn(runtimeFeatures, "refreshFeatureOverridesCache").mockResolvedValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeFeatures, "getFeatureOverridesSnapshot").mockReturnValue({
      cachePath: "/tmp/features.json",
      overrides: {},
    });
    vi.spyOn(runtimeQueryIds, "getSnapshotInfo").mockResolvedValue(null);
    registerQueryIdsCommand(program, ctx);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await program.parseAsync(["node", "bird", "query-ids", "--fresh"]);
    expect(process.exitCode).toBe(1);
    expect(errorSpy.mock.calls.flat().join("\n")).toContain(
      "Query ID refresh failed: No client bundles discovered",
    );
  });
});
