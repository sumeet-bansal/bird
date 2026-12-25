import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CredentialResolver, createCliContext } from "../src/cli/shared.js";

const resolveCredentialsMock = vi.fn<CredentialResolver>(async () => ({
  cookies: { authToken: null, ct0: null, cookieHeader: null, source: null },
  warnings: [],
}));

describe("cli shared", () => {
  let tempHome = "";

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "bird-home-"));
  });

  afterEach(() => {
    rmSync(tempHome, { recursive: true, force: true });
    resolveCredentialsMock.mockClear();
  });

  it("prefers --chrome-profile-dir over --chrome-profile", async () => {
    const ctx = createCliContext([], { ...process.env, HOME: tempHome }, resolveCredentialsMock);
    await ctx.resolveCredentialsFromOptions({
      chromeProfile: "Default",
      chromeProfileDir: "/tmp/Arc Profile",
      cookieSource: ["chrome"],
    });

    expect(resolveCredentialsMock).toHaveBeenCalledTimes(1);
    expect(resolveCredentialsMock.mock.calls[0]?.[0]?.chromeProfile).toBe("/tmp/Arc Profile");
  });

  it("uses chromeProfileDir from config when provided", async () => {
    const configDir = join(tempHome, ".config", "bird");
    mkdirSync(configDir, { recursive: true });
    writeFileSync(
      join(configDir, "config.json5"),
      '{ chromeProfileDir: "/tmp/Brave/Profile 1" }',
      "utf8",
    );

    const ctx = createCliContext([], { ...process.env, HOME: tempHome }, resolveCredentialsMock);
    await ctx.resolveCredentialsFromOptions({ cookieSource: ["chrome"] });

    expect(resolveCredentialsMock).toHaveBeenCalledTimes(1);
    expect(resolveCredentialsMock.mock.calls[0]?.[0]?.chromeProfile).toBe("/tmp/Brave/Profile 1");
  });
});
