import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { createProgram } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import {
  ACCOUNT_CHECK_URL,
  CURRENT_USER_PAGES,
  CURRENT_USER_URLS,
} from "../src/lib/account-check.js";
import { clearHalt, haltEvidence, HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { storePaths, useStoreDir } from "../src/lib/store/location.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { validCookies } from "./twitter-client-fixtures.js";
import {
  ACCOUNT,
  accountPage,
  FakeTwitter,
  lockedConversationBody,
  tempStore,
  tid,
} from "./sync-fixtures.js";

const LOCK_MESSAGE =
  "To protect our users from spam and other malicious activity, this account is temporarily locked. (invented wording)";
const errors = (...list: Array<{ code?: number; message: string }>): string =>
  JSON.stringify({ errors: list });
const HOME = JSON.stringify({ data: { home: { home_timeline_urt: { instructions: [] } } } });

/** An answer of the settings page: `to` is a redirect's target, `url` where a followed one ended. */
type Answer = { status?: number; body?: string; to?: string; url?: string };

describe("what halts the account", () => {
  it.each([
    ["error 326", errors({ code: 326, message: "invented" }), HaltReason.Locked],
    [
      "the temporary-lock message under another code",
      errors({ code: 64, message: LOCK_MESSAGE }),
      HaltReason.Locked,
    ],
    [
      "the temporary-lock message with no code",
      errors({ message: LOCK_MESSAGE }),
      HaltReason.Locked,
    ],
    [
      "error 32, could not authenticate",
      errors({ code: 32, message: "invented" }),
      HaltReason.Auth,
    ],
    [
      "error 89, invalid or expired token",
      errors({ code: 89, message: "invented" }),
      HaltReason.Auth,
    ],
    ["error 239, bad guest token", errors({ code: 239, message: "invented" }), HaltReason.Auth],
    ["error 353, CSRF mismatch", errors({ code: 353, message: "invented" }), HaltReason.Auth],
    [
      "a lock listed after another error",
      errors({ code: 88, message: "invented" }, { code: 326, message: "invented" }),
      HaltReason.Locked,
    ],
    [
      "a rejected session listed after a lock",
      errors({ code: 326, message: "invented" }, { code: 32, message: "invented" }),
      HaltReason.Auth,
    ],
  ])("%s halts", (_name, body, reason) => {
    expect(haltEvidence(body)?.reason).toBe(reason);
  });

  it.each([
    ["a rate limit", errors({ code: 88, message: "Rate limit exceeded." })],
    ["a forbidden answer with another code", errors({ code: 200, message: "Forbidden." })],
    ["a feature mismatch", errors({ code: 336, message: "invented" })],
    ["a missing tweet", errors({ code: 144, message: "No status found with that ID." })],
    ["an empty body", ""],
    ["a body that isn't JSON", "<html>403 Forbidden</html>"],
    ["no errors at all", JSON.stringify({ data: {} })],
    [
      "a tweet whose text says the words",
      JSON.stringify({
        data: { tweet: { full_text: "my account is temporarily locked", code: 326 } },
      }),
    ],
  ])("%s doesn't halt", (_name, body) => {
    expect(haltEvidence(body)).toBeUndefined();
  });
});

describe("the halt, for every logged-in command", () => {
  let root: string;
  let twitter: FakeTwitter;
  const client = (): TwitterClient =>
    new TwitterClient({ cookies: validCookies, fetch: twitter.fetch });

  beforeEach(() => {
    root = tempStore();
    useStoreDir(root);
    twitter = new FakeTwitter();
    spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
    useStoreDir(null);
    rmSync(root, { recursive: true, force: true });
  });

  it("is set by a controlled lock response, whatever command received it, and stops the next request", async () => {
    twitter.route(() => ({ status: 403, body: errors({ code: 326, message: LOCK_MESSAGE }) }));

    const first = await client().getHomeTimeline(1);
    expect(first.success).toBe(false);
    // The client's own retries stop too: the response that shows the lock is the last one.
    const sentBefore = twitter.requests.length;
    expect(sentBefore).toBe(1);
    expect(readHalt(root)).toMatchObject({
      reason: HaltReason.Locked,
      status: 403,
      operation: "HomeTimeline",
    });

    // A second process: a new client finds the halt on disk and sends nothing.
    const second = await client().getHomeTimeline(1);
    expect(second.success).toBe(false);
    expect(await client().getCurrentUser()).toMatchObject({ success: false });
    expect(twitter.requests).toHaveLength(sentBefore);
  });

  it("is set by a lock answered with HTTP 200", async () => {
    twitter.route(() => ({ status: 200, body: errors({ code: 326, message: "invented" }) }));
    await client().getHomeTimeline(1);
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
  });

  it("is not set by a 403 or a 401 that names no lock and no authentication error", async () => {
    let answer = { status: 403, body: errors({ code: 200, message: "Forbidden." }) };
    twitter.route(() => answer);
    await client().getHomeTimeline(1);
    const sent = twitter.requests.length;
    answer = { status: 401, body: "" };
    await client().getHomeTimeline(1);
    expect(twitter.requests.length).toBeGreaterThan(sent);
    expect(readHalt(root)).toBeUndefined();
  });

  it.each([
    ["error 326 and Twitter's words", undefined],
    ["error 326 alone", "invented"],
  ])("is set by a conversation answered with 200, partial data and %s", async (_name, message) => {
    twitter.route(() => ({ status: 200, body: lockedConversationBody(message) }));
    await client().getTweet(tid(1));
    expect(readHalt(root)).toMatchObject({
      reason: HaltReason.Locked,
      status: 200,
      operation: "TweetDetail",
    });
    const sent = twitter.requests.length;
    expect((await client().getHomeTimeline(1)).success).toBe(false);
    expect((await client().getTweet(tid(2))).success).toBe(false);
    expect(twitter.requests).toHaveLength(sent);
  });

  it("is set by a lock beside an error of an unknown shape", async () => {
    const body = JSON.stringify({ errors: [null, { code: {} }, { code: 326, extensions: [] }] });
    twitter.route(() => ({ status: 200, body }));
    await client().getHomeTimeline(1);
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
  });

  const REJECTED = { status: 401, body: errors({ code: 32, message: "invented" }) };
  const UNKNOWN = { status: 404, body: errors({ code: 34, message: "invented" }) };
  const IDENTITY = { body: accountPage() };
  const API_IDENTITY = {
    body: JSON.stringify({ id_str: ACCOUNT.id, screen_name: ACCOUNT.username }),
  };
  const [, SETTINGS, OTHER_SETTINGS, LAST] = CURRENT_USER_URLS;
  const OTHER_PAGE = CURRENT_USER_PAGES.filter((page) => page !== ACCOUNT_CHECK_URL);

  it.each([
    ["a fallback, while a later one succeeds", [SETTINGS, OTHER_SETTINGS], false, true],
    ["a fallback, while the pinned check says nothing", [SETTINGS, LAST], false, false],
    ["the other settings page, while the pinned one says nothing", OTHER_PAGE, false, false],
    ["the pinned check", [ACCOUNT_CHECK_URL], true, false],
    ["every candidate", CURRENT_USER_URLS, true, false],
  ])("an auth error in the account lookup from %s", async (_name, rejecting, halts, found) => {
    twitter.route((url) => {
      if (rejecting.includes(url.href)) {
        return REJECTED;
      }
      return found && url.href === LAST ? API_IDENTITY : UNKNOWN;
    });
    expect((await client().getCurrentUser()).success).toBe(found);
    expect(readHalt(root)?.reason).toBe(halts ? HaltReason.Auth : undefined);
  });

  it.each([
    ["a lock", errors({ code: 326, message: "invented" })],
    [
      "a lock beside a sign-in error",
      errors({ code: 32, message: "invented" }, { code: 326, message: "invented" }),
    ],
  ])("is set by %s from any URL of the account lookup, which then stops", async (_name, body) => {
    twitter.route((url) => (url.href === OTHER_SETTINGS ? { status: 403, body } : UNKNOWN));
    await client().getCurrentUser();
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
    expect(twitter.requests.map((request) => request.url.href)).toEqual(
      [ACCOUNT_CHECK_URL, SETTINGS, OTHER_SETTINGS].map(String),
    );
  });

  it.each([
    ["to the lock page halts", "/account/access", HaltReason.Locked],
    ["to a login page doesn't", "/login", undefined],
  ])("a redirect from the other settings page %s", async (_name, location, halts) => {
    twitter.route((url) =>
      OTHER_PAGE.includes(url.href) ? { status: 302, body: "", headers: { location } } : UNKNOWN,
    );
    await client().getCurrentUser();
    expect(readHalt(root)?.reason).toBe(halts);
  });

  it("checks the account with one request, whatever it answers", async () => {
    twitter.route(() => UNKNOWN);
    expect((await client().checkAccount()).success).toBe(false);
    expect(twitter.requests.map((request) => request.url.href)).toEqual([ACCOUNT_CHECK_URL]);
  });

  // `sync` follows no redirect and reads where one points; the other commands end up there.
  it.each<[string, Answer, HaltReason | undefined]>([
    ["the account's page", { ...IDENTITY }, undefined],
    ["a redirect to the lock page", { status: 302, to: "/account/access" }, HaltReason.Locked],
    [
      "the lock page, though it names the account",
      { ...IDENTITY, url: "https://x.com/account/access?flow=x" },
      HaltReason.Locked,
    ],
    [
      "a page that only says the account is locked",
      { body: "<p>Your account has been locked.</p>" },
      undefined,
    ],
    [
      "a redirect to a login page",
      { status: 302, to: "https://x.com/i/flow/login?redirect_after_login=%2Fsettings" },
      HaltReason.Auth,
    ],
    [
      "a login page, though it names an account",
      { ...IDENTITY, url: "https://x.com/login" },
      HaltReason.Auth,
    ],
    ["a redirect to somewhere else", { status: 302, to: "/home" }, undefined],
    [
      "a redirect to a login page that isn't X's",
      { status: 302, to: "https://portal.invalid/login" },
      undefined,
    ],
    ["a redirect to nowhere", { status: 302 }, undefined],
    ["a 404", { status: 404 }, undefined],
    ["a page that names no account", { body: "<html>Settings</html>" }, undefined],
    [
      "a page with a handle and no id",
      { body: `<script>{"screen_name":"${ACCOUNT.username}"}</script>` },
      undefined,
    ],
  ])("reads the account check's answer: %s", async (_name, answer, halts) => {
    const fetch = async (): Promise<Response> => {
      const headers = answer.to === undefined ? undefined : { location: answer.to };
      const response = new Response(answer.body, { status: answer.status ?? 200, headers });
      return Object.defineProperty(response, "url", { value: answer.url ?? ACCOUNT_CHECK_URL });
    };
    const checked = await new TwitterClient({
      cookies: validCookies,
      fetch: Object.assign(fetch, { preconnect: () => undefined }),
    }).checkAccount();
    expect(readHalt(root)?.reason).toBe(halts);
    const isThePage = answer.body?.startsWith(accountPage()) === true && answer.url === undefined;
    expect(checked.user).toEqual(isThePage ? { ...ACCOUNT, name: "Invented" } : undefined);
  });

  it("keeps the first evidence, except that a rejected session replaces a lock", () => {
    const halt = { since: "2026-03-01T12:00:00.000Z", status: 403, operation: "Likes", detail: "" };
    setHalt(root, { ...halt, reason: HaltReason.Locked });
    setHalt(root, { ...halt, reason: HaltReason.Locked, operation: "Bookmarks" });
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Locked, operation: "Likes" });
    setHalt(root, { ...halt, reason: HaltReason.Auth, operation: "Following" });
    setHalt(root, { ...halt, reason: HaltReason.Locked, operation: "Bookmarks" });
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Auth, operation: "Following" });
  });

  it("still halts when its file can't be read", async () => {
    writeFileSync(storePaths(root).halt, "not json");
    twitter.route(() => ({ body: HOME }));

    expect(readHalt(root)?.reason).toBe(HaltReason.Unreadable);
    expect((await client().getHomeTimeline(1)).success).toBe(false);
    expect(twitter.requests).toEqual([]);
  });

  it("still halts when its directory can't be entered, and can't be cleared then", () => {
    expect(readHalt(root)).toBeUndefined();
    chmodSync(root, 0o000);
    try {
      expect(readHalt(root)?.reason).toBe(HaltReason.Unreadable);
      expect(() => {
        clearHalt(root);
      }).toThrow("EACCES");
    } finally {
      chmodSync(root, 0o700);
    }
    expect(readHalt(root)).toBeUndefined();
    clearHalt(root);
  });

  it("lets requests through again once cleared", async () => {
    setHalt(root, {
      since: "2026-03-01T12:00:00.000Z",
      reason: HaltReason.Locked,
      status: 403,
      operation: "Likes",
      detail: "",
    });
    clearHalt(root);
    twitter.route(() => ({ body: HOME }));
    expect((await client().getHomeTimeline(1)).success).toBe(true);
  });

  it.each([
    ["read", ["read", "1000000000000000001"]],
    ["whoami", ["whoami"]],
    ["likes", ["likes"]],
    ["tweet", ["tweet", "invented text"]],
    ["like", ["like", "1000000000000000001"]],
    ["unlike", ["unlike", "1000000000000000001"]],
    ["unbookmark", ["unbookmark", "1000000000000000001"]],
    ["dms", ["dms"]],
    ["capture-page", ["capture-page", "bookmarks", "--capture-dir", "x", "--request-id", "r"]],
    ["query-ids --fresh", ["query-ids", "--fresh"]],
  ])(
    "refuses `bird %s` with the halted exit code before it resolves credentials",
    async (_name, argv) => {
      setHalt(root, {
        since: "2026-03-01T12:00:00.000Z",
        reason: HaltReason.Locked,
        status: 403,
        operation: "Likes",
        detail: "",
      });
      const credentials = mock(async () => {
        throw new Error("credentials were asked for");
      });
      const program = createProgram(createCliContext([], {}, credentials));
      const exit = spyOn(process, "exit").mockImplementation((code) => {
        throw new Error(`exit ${code}`);
      });

      await expect(program.parseAsync(["node", "bird", ...argv])).rejects.toThrow("exit 5");
      expect(exit).toHaveBeenCalledWith(5);
      expect(credentials).not.toHaveBeenCalled();
    },
  );
});
