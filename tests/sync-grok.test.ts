import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { range } from "es-toolkit";
import { runSync, SyncForm, type SyncReport } from "../src/commands/sync.js";
import { GrokCom } from "../src/lib/grok-com.js";
import { HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { type StorePaths, storePaths } from "../src/lib/store/location.js";
import { readGrokAccount, storedChatIds } from "../src/lib/store/grok-chats.js";
import { WriterLock } from "../src/lib/sync/lock.js";
import { SyncOutcome } from "../src/lib/sync/outcome.js";
import type { SyncStatus } from "../src/lib/sync/report.js";
import { DEFAULT_SYNC_SETTINGS, type SyncSettings } from "../src/lib/sync/run.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { FakeClock, FakeEmbed, FakeIndex, FakeTwitter, tempStore, tid } from "./sync-fixtures.js";
import { validCookies } from "./twitter-client-fixtures.js";

/** `bird sync grok` whole: the real clients, gate and store, over stand-ins for X and grok.com. */

const KEY = "invented-key.invented-claims.invented-signature";
const DAY = 24 * 60 * 60 * 1000;
const IN_X = "CONVERSATION_CREATION_SOURCE_GROK_IN_X";
const PAGE = 60;

type Answer = { status?: number; body: string } | "no answer";
type Chat = { id: string; modifyTime: string; source: string | null; body: string };

const keyBody = (user = "invented-grok-user"): string =>
  JSON.stringify({ data: { grok_account_jwt: { token: KEY, grok_user_id: user, status: "OK" } } });

const chatId = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A chat about the post `tid(n)`. */
function chat(n: number, over: Partial<Chat> = {}): Chat {
  const responses = [
    { responseId: "r1", sender: "human", message: `https://x.com/invented/status/${tid(n)}` },
    { responseId: "r2", sender: "assistant", message: "An invented answer", partial: false },
  ];
  return {
    id: chatId(n),
    modifyTime: "2026-02-01T00:00:00.000Z",
    source: IN_X,
    body: JSON.stringify({ responses, inflightResponses: [] }),
    ...over,
  };
}

describe("bird sync grok", () => {
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let twitter: FakeTwitter;
  let embed: FakeEmbed;
  let index: FakeIndex;
  let settings: SyncSettings;
  let stopping: boolean;
  /** What X answers to the key request, and what grok.com holds, newest change first. */
  let keyAnswer: Answer;
  let chats: Chat[];
  /** What grok.com answers in place of a chat, or of the list under `list`. */
  let instead: Map<string, Answer>;
  /** Runs as grok.com answers for a chat, before the answer leaves. */
  let whileReading: (id: string) => void;
  let asked: Array<{ path: string; headers: Headers; init: RequestInit }>;
  let printed: string[];

  const grokCom: typeof fetch = Object.assign(
    async (input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> => {
      const url = new URL(input instanceof Request ? input.url : String(input));
      expect(url.origin).toBe("https://grok.com");
      expect(url.href).not.toContain(KEY);
      const wanted = /^\/rest\/app-chat\/conversations(?:\/([^/]+)\/responses)?$/.exec(
        url.pathname,
      );
      expect(wanted).not.toBeNull();
      const id = wanted?.[1];
      asked.push({ path: id ?? "list", headers: new Headers(init.headers), init });
      const answer = instead.get(id ?? "list");
      if (answer === "no answer") {
        throw new Error(`invalid header: Bearer ${KEY}`);
      }
      if (answer) {
        return new Response(answer.body, { status: answer.status ?? 200 });
      }
      if (id !== undefined) {
        const body = chats.find((held) => held.id === id)?.body;
        whileReading(id);
        return new Response(body);
      }
      const start = Number(url.searchParams.get("pageToken") ?? 0);
      const conversations = chats.slice(start, start + PAGE).map((held) => ({
        conversationId: held.id,
        title: "An invented title",
        modifyTime: held.modifyTime,
        creationSource: held.source,
      }));
      const nextPageToken = start + PAGE < chats.length ? String(start + PAGE) : "";
      return new Response(JSON.stringify({ conversations, nextPageToken }), {
        headers: { "set-cookie": "invented=1" },
      });
    },
    { preconnect: (): void => undefined },
  );

  const invoke = async (form: SyncForm) => {
    const result = await runSync(
      { form, root, settings },
      {
        now: clock.now,
        sleep: clock.sleep,
        random: () => 0,
        stopRequested: () => stopping,
        embedClient: embed,
        grok: (key) => new GrokCom(key, grokCom),
        index: () => index,
        withIndexCopy: (_storeDir, work) => work((id) => index.facts(id)),
        reader: async (gate) =>
          new TwitterClient({
            cookies: validCookies,
            fetch: twitter.fetch,
            autoRefreshQueryIds: false,
            gate,
          }),
      },
    );
    printed.push(JSON.stringify(result));
    return result;
  };

  const run = async (): Promise<SyncReport> => {
    const result = await invoke(SyncForm.Grok);
    if ("status" in result) {
      throw new Error("expected an outcome, got the store's status");
    }
    return result.report;
  };

  const status = async (): Promise<SyncStatus> => {
    const result = await invoke(SyncForm.Status);
    if (!("status" in result)) {
      throw new Error("expected the store's status");
    }
    return result.status;
  };

  const stored = (n: number): string =>
    readFileSync(path.join(paths.grokChats, `${chatId(n)}.json`), "utf8");

  /** Every file of the store with its name, unzipped. */
  const files = (): Array<{ name: string; text: string }> =>
    existsSync(root)
      ? readdirSync(root, { recursive: true, withFileTypes: true })
          .filter((entry) => entry.isFile())
          .map((entry) => {
            const name = path.join(entry.parentPath, entry.name);
            const bytes = readFileSync(name);
            return { name, text: String(name.endsWith(".gz") ? gunzipSync(bytes) : bytes) };
          })
      : [];

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(root);
    clock = new FakeClock();
    embed = new FakeEmbed();
    index = new FakeIndex();
    settings = { ...DEFAULT_SYNC_SETTINGS, grok: true };
    stopping = false;
    keyAnswer = { body: keyBody() };
    chats = [chat(2), chat(1)];
    instead = new Map();
    whileReading = () => undefined;
    asked = [];
    printed = [];
    twitter = new FakeTwitter().account().route((url) => {
      if (!url.pathname.endsWith("/grokAccountJwtQuery")) {
        return undefined;
      }
      if (keyAnswer === "no answer") {
        throw new Error(`connection reset after ${KEY}`);
      }
      return keyAnswer;
    });
    for (const stream of ["error", "warn", "log"] as const) {
      spyOn(console, stream).mockImplementation((...said: unknown[]) => {
        printed.push(said.map((part) => Bun.inspect(part)).join(" "));
      });
    }
  });

  afterEach(() => {
    // Whatever a test did, the key is in no file and nothing printed, nor is its answer archived.
    try {
      const held = files();
      const texts = [...held.map(({ text }) => text), ...printed];
      expect(texts.filter((text) => text.includes(KEY))).toEqual([]);
      expect(held.filter(({ name }) => name.includes("grokAccountJwt"))).toEqual([]);
      expect(twitter.unexpected).toEqual([]);
    } finally {
      mock.restore();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("stores the chats had inside X and the posts they are about, then only what changed", async () => {
    const precise = '{"responses":[{"sender":"human","message":"hi","n":12345678901234567890}]}';
    chats = [
      chat(3, { body: precise }),
      chat(2),
      ...["CONVERSATION_CREATION_SOURCE_INVENTED_APP", "GROK_IN_X", "", null].map((source, n) =>
        chat(90 + n, { source }),
      ),
      chat(1),
    ];
    index.settle([tid(1)]);
    embed.tweet(tid(2));

    expect(await run()).toEqual({
      outcome: SyncOutcome.Complete,
      grok: {
        listed: 3,
        elsewhere: 4,
        unreadable: 0,
        added: 3,
        updated: 0,
        left: 0,
        failed: 0,
        posts: { missing: 1, answered: 1 },
        requests: { twitter: 2, grok: 4, embed: 2 },
      },
    });
    expect(asked.map((request) => request.path)).toEqual(["list", chatId(3), chatId(2), chatId(1)]);
    expect(storedChatIds(paths).toSorted()).toEqual([chatId(1), chatId(2), chatId(3)]);
    expect(stored(3)).toContain(precise);
    expect(embed.asked).toEqual(["20", tid(2)]);
    const archived = files().filter(({ name }) => name.includes("tweet-result"));
    expect(archived.some(({ text }) => text.includes(tid(2)))).toBe(true);
    expect(readGrokAccount(paths)).toBe("invented-grok-user");

    // Nothing is sent at all until a day after the last request to grok.com.
    const wait = Date.parse((await status()).grok.nextDueAt ?? "") - clock.now().getTime();
    clock.advance(wait - 1);
    expect(await run()).toMatchObject({ outcome: "complete" });
    expect([twitter.requests.length, asked.length]).toEqual([2, 4]);
    clock.advance(1);

    // Then one chat changed and one left the list, which costs its copy nothing.
    index.settle([tid(2)]);
    const grown = '{"responses":[{"sender":"human","message":"and another thing"}]}';
    chats = [chat(1, { modifyTime: "2026-03-02T00:00:00.000Z", body: grown }), chat(2)];
    expect(await run()).toMatchObject({
      outcome: "complete",
      grok: { listed: 2, added: 0, updated: 1, requests: { twitter: 1, grok: 2, embed: 0 } },
    });
    expect(storedChatIds(paths)).toHaveLength(3);
    expect(stored(1)).toContain(grown);
    expect(await status()).toMatchObject({
      halt: null,
      requests: {
        grok: { sent: 2 },
        // The Grok requests are in no count of the account's.
        account: { sent: 1 },
        otherCommands: { grokAccountJwtQuery: 1 },
      },
      grok: { enabled: true, chats: 3, lastRun: { outcome: "complete" } },
    });
  });

  it("sends grok.com the key and nothing else of the account, and follows no redirect", async () => {
    await run();

    expect(asked).toHaveLength(3);
    for (const { headers, init } of asked) {
      expect(headers.get("user-agent")).toBe("bird");
      expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
      expect([...headers.keys()].toSorted()).toEqual([
        "accept",
        "authorization",
        "user-agent",
        "x-xai-request-id",
        "x-xai-token-auth",
      ]);
      expect(init.redirect).toBe("manual");
    }
  });

  it.each<[string, Answer, string]>([
    ["is malformed", { body: JSON.stringify({ data: { renamed: { token: KEY } } }) }, "HTTP 200"],
    ["is no JSON", { body: `<p>${KEY}</p>` }, "HTTP 200"],
    ["is refused", { status: 403, body: keyBody() }, "HTTP 403"],
    ["gives the key for an id", { body: keyBody(KEY) }, "HTTP 200"],
    ["never comes", "no answer", "no answer"],
  ])("asks grok.com for nothing when X's answer %s", async (_name, answer, why) => {
    keyAnswer = answer;

    expect(await run()).toMatchObject({ outcome: "error", detail: expect.stringContaining(why) });
    expect(twitter.count("grokAccountJwtQuery")).toBe(1);
    expect(asked).toEqual([]);
    expect(readHalt(root)).toBeUndefined();
  });

  it("halts on a lock in X's answer, and asks for no key while a halt stands", async () => {
    // A lock can come beside the key, in words that quote it.
    const errors = [{ code: 326, message: `invented lock of ${KEY}` }];
    keyAnswer = { body: JSON.stringify({ ...JSON.parse(keyBody()), errors }) };
    expect(await run()).toMatchObject({ outcome: "halted" });
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);

    rmSync(paths.halt);
    setHalt(root, {
      since: clock.now().toISOString(),
      reason: HaltReason.Auth,
      status: 401,
      operation: "invented",
      detail: "",
    });
    expect(await run()).toMatchObject({ outcome: "halted" });
    expect(twitter.count("grokAccountJwtQuery")).toBe(1);
    expect(asked).toEqual([]);
  });

  it.each([401, 403, 429])(
    "ends on a %p from grok.com, keeps what it has, and never halts Twitter",
    async (code) => {
      const errors = [{ code: 326, message: "temporarily locked" }, { code: 32 }];
      instead.set(chatId(1), { status: code, body: JSON.stringify({ errors, said: KEY }) });
      chats = [chat(2), chat(1), chat(3)];

      expect(await run()).toMatchObject({
        outcome: "error",
        detail: `a chat: grok.com refused it (HTTP ${code})`,
        grok: { added: 1, left: 2, failed: 1, posts: { missing: 1, answered: 1 } },
      });
      expect(asked).toHaveLength(3);
      expect(twitter.count("grokAccountJwtQuery")).toBe(1);
      expect(readHalt(root)).toBeUndefined();

      // A chat that is always refused comes after the others, so they are read.
      clock.advance(DAY);
      expect(await run()).toMatchObject({ outcome: "error", grok: { added: 1, left: 1 } });
      clock.advance(DAY);
      instead.clear();
      expect(await run()).toMatchObject({ outcome: "complete", grok: { added: 1, left: 0 } });
    },
  );

  it("skips a chat that can't be read, and stops at three in a row", async () => {
    chats = range(1, 8).map((n) => chat(n));
    instead.set(chatId(1), { status: 500, body: "" });
    instead.set(chatId(2), "no answer");
    for (const n of [4, 5, 6]) {
      instead.set(chatId(n), { body: '{"renamed":[]}' });
    }

    expect(await run()).toMatchObject({
      outcome: "error",
      detail: expect.stringContaining("3 chats in a row"),
      grok: { added: 1, failed: 5, left: 6 },
    });

    clock.advance(DAY);
    asked = [];
    instead = new Map([[chatId(1), { status: 500, body: "" }]]);
    expect(await run()).toMatchObject({
      outcome: "complete",
      grok: { added: 5, failed: 1, left: 1 },
    });
    // The one not tried yet came first.
    expect(asked[1]?.path).toBe(chatId(7));
  });

  it("stores nothing of another Grok account", async () => {
    await run();
    clock.advance(DAY);
    asked = [];
    keyAnswer = { body: keyBody("someone-else") };
    chats = [chat(5)];

    expect(await run()).toMatchObject({ outcome: "error" });
    expect(asked).toEqual([]);
    expect(storedChatIds(paths)).toHaveLength(2);
    expect(readGrokAccount(paths)).toBe("invented-grok-user");
  });

  it("reads a chat again that changed while it was read, or that Grok was still answering", async () => {
    const unfinished = JSON.stringify({ responses: [{ sender: "assistant", partial: true }] });
    const empty = JSON.stringify({ responses: [] });
    const inFlight = JSON.stringify({ responses: [{ sender: "human" }], inflightResponses: [{}] });
    chats = [
      chat(1),
      chat(2, { body: unfinished }),
      chat(3, { body: inFlight }),
      chat(4),
      chat(5, { body: empty }),
    ];
    whileReading = (id) => {
      chats = chats.map((held) =>
        held.id === id && id === chatId(1)
          ? { ...held, modifyTime: "2026-03-01T12:00:05.000Z" }
          : held,
      );
    };
    await run();
    clock.advance(DAY);
    asked = [];
    chats = chats.map((held) => ({ ...held, body: chat(1).body }));

    expect(await run()).toMatchObject({ grok: { added: 0, updated: 4 } });
    expect(asked.map((request) => request.path)).toEqual([
      "list",
      chatId(1),
      chatId(2),
      chatId(3),
      chatId(5),
    ]);
  });

  it.each<[string, Answer]>([
    ["an empty chat", { body: '{"responses":[],"inflightResponses":[]}' }],
    ["no chat", { body: '{"responses":"renamed"}' }],
    ["half a body", { body: '{"responses":[{"sender":"hum' }],
  ])(
    "keeps the stored copy of a changed chat when grok.com answers with %s",
    async (_n, answer) => {
      await run();
      const before = stored(1);
      clock.advance(DAY);
      chats = [chat(1, { modifyTime: "2026-03-02T00:00:00.000Z" })];
      instead.set(chatId(1), answer);

      expect(await run()).toMatchObject({ outcome: "complete", grok: { failed: 1, left: 1 } });
      expect(stored(1)).toBe(before);

      clock.advance(DAY);
      instead.clear();
      expect(await run()).toMatchObject({ outcome: "complete", grok: { updated: 1, left: 0 } });
    },
  );

  it("stores no answer that repeats the key", async () => {
    instead.set(chatId(1), { body: JSON.stringify({ responses: [], said: KEY }) });

    expect(await run()).toMatchObject({ grok: { added: 1, failed: 1 } });
  });

  it("knows a refusal whose body breaks off", async () => {
    const broken = new ReadableStream({ pull: (stream) => stream.error(new Error("reset")) });
    const reader = new GrokCom(
      KEY,
      Object.assign(async () => new Response(broken, { status: 429 }), { preconnect: () => {} }),
    );
    expect(await reader.chat(chatId(1))).toMatchObject({ status: 429 });
  });

  it("goes on the next day where the cap stopped it, new chats before changed ones", async () => {
    chats = range(1, 131).map((n) => chat(n));

    // Three pages of the list leave 97 of the 100 requests for chats.
    expect(await run()).toMatchObject({
      outcome: "budget",
      grok: { listed: 130, added: 97, left: 33, requests: { grok: 100 } },
    });

    clock.advance(DAY);
    asked = [];
    chats = chats.map((held) =>
      held.id === chatId(1) ? { ...held, modifyTime: "2026-03-02T00:00:00.000Z" } : held,
    );
    expect(await run()).toMatchObject({ outcome: "complete", grok: { added: 33, updated: 1 } });
    expect(asked.slice(3).map((request) => request.path)).toEqual(
      [...range(98, 131), 1].map(chatId),
    );
  });

  it("stops on a signal with what it has", async () => {
    whileReading = () => {
      stopping = asked.length === 3;
    };
    chats = [chat(1), chat(2), chat(3)];

    expect(await run()).toMatchObject({ outcome: "error", grok: { added: 1, left: 2 } });
    expect(storedChatIds(paths)).toEqual([chatId(1)]);

    clock.advance(DAY);
    stopping = false;
    whileReading = () => undefined;
    expect(await run()).toMatchObject({ outcome: "complete", grok: { added: 2, left: 0 } });
  });

  it("writes nothing more once another run holds the store", async () => {
    whileReading = () => {
      rmSync(paths.grokLock);
      WriterLock.acquire(paths.grokLock);
    };

    expect(await run()).toMatchObject({ outcome: "error", grok: { added: 0 } });
    expect(storedChatIds(paths)).toEqual([]);
    expect(embed.asked).toEqual([]);
  });

  it("sends nothing before it is due, not even the check of a lock", async () => {
    await run();
    const sent = twitter.requests.length;
    setHalt(root, {
      since: clock.now().toISOString(),
      reason: HaltReason.Locked,
      status: 200,
      operation: "invented",
      detail: "",
    });
    clock.advance(DAY / 2);

    expect(await run()).toMatchObject({ outcome: "complete" });
    expect(twitter.requests).toHaveLength(sent);
  });

  it("runs only where the config turns it on, one at a time", async () => {
    settings = { ...settings, grok: false };
    expect(await run()).toMatchObject({ outcome: "error" });

    settings = { ...settings, grok: true };
    const other = WriterLock.acquire(paths.grokLock);
    expect(await run()).toMatchObject({ outcome: "busy" });
    other?.release();
    expect([twitter.requests.length, asked.length]).toEqual([0, 0]);
  });
});
