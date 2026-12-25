import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CredentialResolver, createCliContext } from "../src/cli/shared.js";
import { CookieSource } from "../src/lib/cookies.js";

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
      cookieSource: [CookieSource.Chrome],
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
    await ctx.resolveCredentialsFromOptions({ cookieSource: [CookieSource.Chrome] });

    expect(resolveCredentialsMock).toHaveBeenCalledTimes(1);
    expect(resolveCredentialsMock.mock.calls[0]?.[0]?.chromeProfile).toBe("/tmp/Brave/Profile 1");
  });
});

describe("cli shared config files", () => {
  let tempHome = "";
  let previousCwd = "";
  let messages: string[] = [];
  let restoreConsole = (): void => {};

  beforeEach(() => {
    tempHome = mkdtempSync(join(tmpdir(), "bird-home-"));
    // ./.birdrc.json5 is read from the working directory; keep a checkout's own out of the fixture.
    previousCwd = process.cwd();
    process.chdir(tempHome);
    messages = [];
    const spy = vi.spyOn(console, "error").mockImplementation((message?: unknown) => {
      messages.push(String(message));
    });
    restoreConsole = () => {
      spy.mockRestore();
    };
  });

  afterEach(() => {
    process.chdir(previousCwd);
    rmSync(tempHome, { recursive: true, force: true });
    restoreConsole();
  });

  function writeGlobalConfig(contents: string): string {
    const configDir = join(tempHome, ".config", "bird");
    mkdirSync(configDir, { recursive: true });
    const configPath = join(configDir, "config.json5");
    writeFileSync(configPath, contents, "utf8");
    return configPath;
  }

  function warnings(): string[] {
    return messages;
  }

  it("reads every documented field", () => {
    const fields = {
      cookieSource: ["firefox", "safari"],
      chromeProfile: "Default",
      chromeProfileDir: "/tmp/Invented Profile",
      firefoxProfile: "work",
      cookieTimeoutMs: 30000,
      timeoutMs: 5000,
      quoteDepth: 2,
    };
    writeGlobalConfig(JSON.stringify(fields));
    const ctx = createCliContext([], { ...process.env, HOME: tempHome });
    expect(ctx.config).toEqual(fields);
    expect(ctx.resolveTimeoutFromOptions({})).toBe(5000);
    expect(warnings()).toEqual([]);
  });

  it("ignores keys it doesn't name without a warning", () => {
    for (const extra of [
      "someFutureSetting: { nested: true }",
      'theme: "dark"',
      "retries: [1, 2]",
      "timeout: null",
      "toString: 1",
      "constructor: 1",
      "hasOwnProperty: 1",
    ]) {
      messages = [];
      writeGlobalConfig(`{ timeoutMs: 7000, ${extra} }`);
      const ctx = createCliContext([], { ...process.env, HOME: tempHome });
      expect(ctx.resolveTimeoutFromOptions({})).toBe(7000);
      expect(warnings()).toEqual([]);
    }
  });

  it("warns and ignores a config that is not JSON5", () => {
    for (const contents of ["{ timeoutMs: 5000,, }", "", "{ timeoutMs: 5000", "timeoutMs: 5000"]) {
      messages = [];
      const configPath = writeGlobalConfig(contents);
      const ctx = createCliContext([], { ...process.env, HOME: tempHome });
      expect(ctx.config).toEqual({});
      expect(warnings()).toEqual([
        expect.stringContaining(`Failed to parse config at ${configPath}: JSON5:`),
      ]);
    }
  });

  it("lets a local field mask the global one, whatever its type", async () => {
    writeGlobalConfig('{ timeoutMs: 5000, cookieSource: "firefox", quoteDepth: 3 }');
    writeFileSync(
      join(tempHome, ".birdrc.json5"),
      "{ timeoutMs: null, cookieSource: 5, quoteDepth: { depth: 1 } }",
      "utf8",
    );
    const ctx = createCliContext([], { HOME: tempHome }, resolveCredentialsMock);
    expect(ctx.resolveTimeoutFromOptions({})).toBeUndefined();
    expect(ctx.resolveQuoteDepthFromOptions({})).toBeUndefined();
    await ctx.resolveCredentialsFromOptions({});
    expect(resolveCredentialsMock.mock.calls.at(-1)?.[0]?.cookieSource).toEqual([
      CookieSource.Safari,
      CookieSource.Chrome,
      CookieSource.Firefox,
    ]);
    expect(warnings()).toEqual([]);
  });

  it("reads a local config over the global one", () => {
    writeGlobalConfig("{ timeoutMs: 5000, quoteDepth: 3 }");
    writeFileSync(join(tempHome, ".birdrc.json5"), "{ timeoutMs: 9000 }", "utf8");
    const ctx = createCliContext([], { HOME: tempHome });
    expect(ctx.resolveTimeoutFromOptions({})).toBe(9000);
    expect(ctx.resolveQuoteDepthFromOptions({})).toBe(3);
  });

  it("normalizes config cookie sources where credentials resolve, skipping non-strings", async () => {
    const cases = [
      ['{ cookieSource: "Chrome" }', [CookieSource.Chrome]],
      ['{ cookieSource: [" firefox ", 5, "SAFARI"] }', [CookieSource.Firefox, CookieSource.Safari]],
      [
        "{ cookieSource: [5, null] }",
        [CookieSource.Safari, CookieSource.Chrome, CookieSource.Firefox],
      ],
      ["{ cookieSource: [] }", [CookieSource.Safari, CookieSource.Chrome, CookieSource.Firefox]],
      ["{ cookieSource: 5 }", [CookieSource.Safari, CookieSource.Chrome, CookieSource.Firefox]],
      [
        "{ cookieSource: { chrome: true } }",
        [CookieSource.Safari, CookieSource.Chrome, CookieSource.Firefox],
      ],
    ] as const;
    for (const [contents, expected] of cases) {
      messages = [];
      writeGlobalConfig(contents);
      const resolver = vi.fn<CredentialResolver>(async () => ({
        cookies: { authToken: null, ct0: null, cookieHeader: null, source: null },
        warnings: [],
      }));
      const ctx = createCliContext([], { HOME: tempHome }, resolver);
      await ctx.resolveCredentialsFromOptions({});
      expect(resolver.mock.calls[0]?.[0]?.cookieSource).toEqual([...expected]);
      expect(warnings()).toEqual([]);
    }
  });

  it("rejects an unknown config cookie source when credentials resolve", () => {
    writeGlobalConfig('{ cookieSource: ["chrome", "netscape"] }');
    const ctx = createCliContext([], { HOME: tempHome }, resolveCredentialsMock);
    expect(warnings()).toEqual([]);
    expect(() => ctx.resolveCredentialsFromOptions({})).toThrow(
      'Invalid --cookie-source "netscape". Allowed: safari, chrome, firefox.',
    );
  });

  it("reads numeric strings for timeouts and quote depth", async () => {
    writeGlobalConfig('{ timeoutMs: "20000", cookieTimeoutMs: "30000", quoteDepth: "2" }');
    const resolver = vi.fn<CredentialResolver>(async () => ({
      cookies: { authToken: null, ct0: null, cookieHeader: null, source: null },
      warnings: [],
    }));
    const ctx = createCliContext([], { HOME: tempHome }, resolver);
    expect(ctx.resolveTimeoutFromOptions({})).toBe(20000);
    expect(ctx.resolveQuoteDepthFromOptions({})).toBe(2);
    await ctx.resolveCredentialsFromOptions({ cookieSource: [CookieSource.Chrome] });
    expect(resolver.mock.calls[0]?.[0]?.cookieTimeoutMs).toBe(30000);
  });

  it("ignores a field of the wrong type on its own, without a warning", () => {
    for (const field of [
      "timeoutMs: { ms: 5 }",
      "timeoutMs: null",
      "timeoutMs: false",
      "quoteDepth: { depth: 1 }",
      "quoteDepth: true",
    ]) {
      messages = [];
      writeGlobalConfig(`{ ${field}, chromeProfile: "Default" }`);
      const ctx = createCliContext([], { HOME: tempHome });
      expect(ctx.config.chromeProfile).toBe("Default");
      expect(ctx.resolveTimeoutFromOptions({})).toBeUndefined();
      expect(ctx.resolveQuoteDepthFromOptions({})).toBeUndefined();
      expect(warnings()).toEqual([]);
    }
  });

  it("reads a config whose top level is not an object as empty, without a warning", () => {
    for (const contents of ["null", "[1, 2]", "5", '"text"', "true"]) {
      messages = [];
      writeGlobalConfig(contents);
      const ctx = createCliContext([], { HOME: tempHome });
      expect(ctx.config.chromeProfile).toBeUndefined();
      expect(ctx.resolveTimeoutFromOptions({})).toBeUndefined();
      expect(warnings()).toEqual([]);
    }
  });
});
