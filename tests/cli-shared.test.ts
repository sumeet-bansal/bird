import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createProgram } from "../src/cli/program.js";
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
    resolveCredentialsMock.mockClear();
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

  it("says why a config that is not JSON5 can't be used", () => {
    for (const contents of ["{ timeoutMs: 5000,, }", "", "{ timeoutMs: 5000", "timeoutMs: 5000"]) {
      messages = [];
      const configPath = writeGlobalConfig(contents);
      const ctx = createCliContext([], { ...process.env, HOME: tempHome });
      expect(ctx.config).toEqual({});
      expect(ctx.configError).toStartWith(`Failed to parse config at ${configPath}: JSON5:`);
      expect(warnings()).toEqual([
        expect.stringContaining(`Failed to parse config at ${configPath}: JSON5:`),
      ]);
    }
  });

  it.each([
    ["storeDir", ["5", "null", "true", '["/invented"]', '""', '"  "']],
    ["sync.dailyRequests", ['"100"', "null", "true", "0", "-1", "1.5", "Infinity", "NaN"]],
    [
      "sync.timelines",
      ['"on"', "null", "30", "{ forYou: 0 }", "{ following: '15' }", "{ foryou: 15 }"],
    ],
    ["sync.grok", ['"true"', "null", "1", "{}"]],
    ["sync.accountDailyRequests", ['"5500"', "null", "0", "-1", "1.5", "Infinity"]],
  ])("refuses a %s it can't use, whatever else the config holds", (field, values) => {
    for (const value of values) {
      const entry =
        field === "storeDir"
          ? `storeDir: ${value}`
          : `sync: { ${field.slice("sync.".length)}: ${value} }`;
      writeGlobalConfig(`{ ${entry}, timeoutMs: 5000 }`);
      const { configError } = createCliContext([], { HOME: tempHome });
      expect(configError, value).toStartWith(`Invalid config: ${field} must be`);
    }
  });

  it("refuses a storeDir that is a file or can't be reached, and takes one still to be made", () => {
    const configError = (): string | undefined =>
      createCliContext([], { HOME: tempHome }).configError;
    writeGlobalConfig('{ storeDir: "~/held/store" }');
    expect(configError()).toBeUndefined();
    const held = join(tempHome, "held");
    mkdirSync(held);
    chmodSync(held, 0o000);
    try {
      expect(configError()).toStartWith("Invalid config: storeDir must be");
    } finally {
      chmodSync(held, 0o700);
    }
    writeFileSync(join(held, "store"), "");
    expect(configError()).toStartWith("Invalid config: storeDir must be");
  });

  it("refuses a BIRD_ARCHIVE_DIR it can't use, before credentials", async () => {
    writeFileSync(join(tempHome, "a-file"), "");
    const exit = spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      for (const value of ["", " ", "off", "archive", "./archive", join(tempHome, "a-file")]) {
        const env = { HOME: tempHome, BIRD_ARCHIVE_DIR: value };
        const ctx = createCliContext([], env, resolveCredentialsMock);
        expect(ctx.configError, value).toStartWith("BIRD_ARCHIVE_DIR must be an absolute path");
        const run = createProgram(ctx).parseAsync(["node", "bird", "read", "1000000000000000001"]);
        await expect(run).rejects.toThrow("exit 1");
      }
      expect(resolveCredentialsMock).not.toHaveBeenCalled();
    } finally {
      exit.mockRestore();
    }
    for (const [value, dir] of [
      [join(tempHome, "to-be-made"), join(tempHome, "to-be-made")],
      ["~/archive", join(tempHome, "archive")],
    ]) {
      const ctx = createCliContext([], { HOME: tempHome, BIRD_ARCHIVE_DIR: value });
      expect(ctx.configError).toBeUndefined();
      expect(ctx.archiveDir).toBe(dir);
    }
  });

  it("judges the two fields once the files merge, so a usable local value repairs a bad one", () => {
    writeGlobalConfig("{ storeDir: 5, sync: { dailyRequests: 0 } }");
    writeFileSync(
      join(tempHome, ".birdrc.json5"),
      '{ storeDir: "~/store", sync: { dailyRequests: 7 } }',
    );
    const ctx = createCliContext([], { HOME: tempHome });
    expect(ctx.configError).toBeUndefined();
    expect(ctx.config).toEqual({ storeDir: "~/store", sync: { dailyRequests: 7 } });
  });

  it("takes a store and a request cap it can use", () => {
    writeGlobalConfig('{ storeDir: "~/store", sync: { dailyRequests: 1 } }');
    const ctx = createCliContext([], { HOME: tempHome });
    expect(ctx.configError).toBeUndefined();
    expect(ctx.config).toEqual({ storeDir: "~/store", sync: { dailyRequests: 1 } });
  });

  const UNPARSED = '{ storeDir: "/invented/store"';
  it.each([
    ["read", UNPARSED, ["read", "1000000000000000001"]],
    ["read", "{ storeDir: 5 }", ["read", "1000000000000000001"]],
    ["query-ids --fresh", UNPARSED, ["query-ids", "--fresh"]],
    ["sync", UNPARSED, ["sync"]],
    ["sync", "{ storeDir: 5 }", ["sync"]],
    ["sync", "{ sync: { dailyRequests: 0 } }", ["sync"]],
    ["sync --status", UNPARSED, ["sync", "--status"]],
    ["sync --resume", UNPARSED, ["sync", "--resume"]],
  ])("stops `bird %s` under the config %s, before credentials", async (_name, config, argv) => {
    writeGlobalConfig(config);
    const printed = spyOn(console, "log").mockImplementation(() => undefined);
    const exit = spyOn(process, "exit").mockImplementation((code) => {
      throw new Error(`exit ${code}`);
    });
    try {
      const ctx = createCliContext([], { HOME: tempHome }, resolveCredentialsMock);
      const run = createProgram(ctx).parseAsync(["node", "bird", ...argv]);
      await expect(run).rejects.toThrow("exit 1");
      expect(resolveCredentialsMock).not.toHaveBeenCalled();
      const why = config === UNPARSED ? "Failed to parse config" : "Invalid config";
      expect(messages.join("\n")).toContain(why);
      if (argv[0] === "sync") {
        expect(printed.mock.calls[0]?.[0]).toContain('"outcome":"error"');
      }
    } finally {
      exit.mockRestore();
      printed.mockRestore();
    }
  });

  it("doesn't take a config it can't reach for one that isn't there", () => {
    writeGlobalConfig('{ storeDir: "/invented/store" }');
    const configDir = join(tempHome, ".config", "bird");
    chmodSync(configDir, 0o000);
    try {
      expect(createCliContext([], { HOME: tempHome }).configError).toContain("EACCES");
    } finally {
      chmodSync(configDir, 0o700);
    }
    rmSync(configDir, { recursive: true });
    expect(createCliContext([], { HOME: tempHome }).configError).toBeUndefined();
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
