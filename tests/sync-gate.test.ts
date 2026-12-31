import { afterEach, beforeEach, describe, expect, it, mock, spyOn } from "bun:test";
import { chmodSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { range } from "es-toolkit";
import { ACCOUNT_CHECK_URL } from "../src/lib/account-check.js";
import { HaltReason, readHalt, setHalt } from "../src/lib/halt.js";
import { readArchiveEntry } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths } from "../src/lib/store/location.js";
import { recordRequest } from "../src/lib/store/request-record.js";
import { readState, SyncStateStore } from "../src/lib/sync/state.js";
import {
  GateRefusal,
  type GateRules,
  ReadKind,
  readKindOf,
  StopReason,
  SYNC_RULES,
  SyncGate,
  TIMELINES_RULES,
} from "../src/lib/sync/sync-gate.js";
import { QUERY_IDS } from "../src/lib/twitter-client-constants.js";
import { FakeClock, lockedConversationBody, tempStore } from "./sync-fixtures.js";

const HOUR_MS = 60 * 60 * 1000;
const GRAPHQL = "https://x.com/i/api/graphql/inventedQueryId";
const BOOKMARKS = `${GRAPHQL}/Bookmarks?variables=%7B%7D`;
const FOLLOWERS = "https://x.com/i/api/1.1/followers/list.json?user_id=1&count=100";
const LOCKED = JSON.stringify({
  errors: [{ code: 326, message: "This account is temporarily locked. (invented wording)" }],
});

describe("the sync gate", () => {
  let root: string;
  let paths: StorePaths;
  let clock: FakeClock;
  let sent: string[];
  let lockHeld: boolean;
  let stopping: boolean;

  const gateWith = (
    options: { cap?: number; accountCap?: number; resume?: boolean; rules?: GateRules } = {},
  ): SyncGate =>
    new SyncGate({
      root,
      rules: options.rules ?? SYNC_RULES,
      state: new SyncStateStore(paths.state, () => true),
      lock: { isHeld: () => lockHeld },
      cap: options.cap ?? 300,
      accountCap: options.accountCap ?? 5500,
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      stopRequested: () => stopping,
      accountCheckWhileHalted: options.resume ?? false,
    });

  const answer =
    (body = "{}", status = 200) =>
    async (url: string): Promise<Response> => {
      sent.push(url);
      return new Response(body, { status });
    };

  beforeEach(() => {
    root = tempStore();
    paths = storePaths(root);
    clock = new FakeClock();
    sent = [];
    lockHeld = true;
    stopping = false;
    // Setting the halt says so on stderr.
    spyOn(console, "error").mockImplementation(() => undefined);
  });

  afterEach(() => {
    mock.restore();
    rmSync(root, { recursive: true, force: true });
  });

  it("records a request before sending it, then archives the answer under the same id", async () => {
    const gate = gateWith();
    const seen: number[] = [];
    await gate.request(BOOKMARKS, { method: "GET" }, async () => {
      seen.push(readState(paths.state).requests.length);
      return new Response('{"data":{}}');
    });

    expect(seen).toEqual([1]);
    const [request] = readState(paths.state).requests;
    expect(request?.operation).toBe("Bookmarks");
    expect(request?.answered).toEndWith(`-Bookmarks-${request?.id}`);
    expect(readArchiveEntry(paths.archive, request?.answered ?? "").body).toBe('{"data":{}}');
  });

  it("counts a request that got no response", async () => {
    const gate = gateWith({ cap: 2 });
    const timeout = async (): Promise<Response> => {
      throw new Error("timed out");
    };
    await expect(gate.request(BOOKMARKS, {}, timeout)).rejects.toThrow("no response");
    await expect(gate.request(BOOKMARKS, {}, timeout)).rejects.toThrow("no response");

    expect(gate.sent).toBe(2);
    expect(readState(paths.state).requests).toHaveLength(2);
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(gate.stop?.reason).toBe(StopReason.Budget);
    expect(sent).toEqual([]);
  });

  it("stops at the cap: of seven requests under a cap of five, five are sent", async () => {
    const gate = gateWith({ cap: 5 });
    const results = [];
    for (let attempt = 0; attempt < 7; attempt += 1) {
      results.push(
        await gate.request(BOOKMARKS, {}, answer()).then(
          () => "sent",
          () => "refused",
        ),
      );
    }
    expect(results).toEqual(["sent", "sent", "sent", "sent", "sent", "refused", "refused"]);
    expect(sent).toHaveLength(5);
    expect(gate.stop?.reason).toBe(StopReason.Budget);
  });

  it("counts requests an earlier run sent in the last 24 hours, and forgets older ones", async () => {
    await gateWith({ cap: 2 }).request(BOOKMARKS, {}, answer());
    await gateWith({ cap: 2 }).request(BOOKMARKS, {}, answer());
    await expect(gateWith({ cap: 2 }).request(BOOKMARKS, {}, answer())).rejects.toThrow(
      GateRefusal,
    );

    clock.advance(24 * 60 * 60 * 1000 + 1000);
    await gateWith({ cap: 2 }).request(BOOKMARKS, {}, answer());
    expect(sent).toHaveLength(3);
  });

  /** Records a request of another bird command, sent `hoursAgo` before the clock. */
  const sentByAnother = (hoursAgo: number): void => {
    const at = new Date(clock.now().getTime() - hoursAgo * HOUR_MS);
    recordRequest(paths.requests, "SearchTimeline", at);
  };

  it("sends nothing once every command together reached the account's limit", async () => {
    // Two that count, and one too old.
    sentByAnother(1);
    sentByAnother(23);
    sentByAnother(25);
    const gate = gateWith({ accountCap: 4 });
    await gate.request(BOOKMARKS, {}, answer());
    // A request of sync's own counts once, though its state holds it too.
    await gate.request(BOOKMARKS, {}, answer());
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow("the account made 4");
    expect(gate.stop?.reason).toBe(StopReason.Budget);
    expect(sent).toHaveLength(2);
    await expect(gateWith({ accountCap: 4 }).admitQueryIdScrape()).rejects.toThrow(GateRefusal);
  });

  it("notices what other commands send while it waits its turn", async () => {
    await gateWith({ accountCap: 3 }).request(BOOKMARKS, {}, answer());
    sentByAnother(0.001);
    const { sleep } = clock;
    clock.sleep = async (ms) => {
      sentByAnother(0.001);
      await sleep(ms);
    };
    await expect(gateWith({ accountCap: 3 }).request(BOOKMARKS, {}, answer())).rejects.toThrow(
      GateRefusal,
    );
    expect(sent).toHaveLength(1);
  });

  it("sends nothing when the account's requests can't be counted", async () => {
    writeFileSync(paths.requests, "a file where the record belongs");
    const gate = gateWith();
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow("could not be counted");
    expect(gate.stop?.reason).toBe(StopReason.Failed);
    expect(sent).toEqual([]);
  });

  it("sends at most 60 requests in any hour, evenly spread, whatever they ask", async () => {
    const at: number[] = [];
    const detail = `${GRAPHQL}/TweetDetail`;
    const urls = [BOOKMARKS, detail, `${GRAPHQL}/Likes`, ACCOUNT_CHECK_URL];
    let gate = gateWith();
    for (const index of range(150)) {
      // A new run now and then doesn't start the spacing over, and a scrape takes its turn too.
      gate = index % 40 === 39 ? gateWith() : gate;
      if (index % 25 === 24) {
        await gate.admitQueryIdScrape();
        at.push(clock.now().getTime());
      } else {
        await gate.request(urls[index % urls.length] ?? detail, {}, async () => {
          at.push(clock.now().getTime());
          return new Response("{}");
        });
      }
    }
    expect(at).toHaveLength(150);
    for (const time of at) {
      expect(at.filter((other) => other > time - HOUR_MS && other <= time).length).toBeLessThan(61);
    }
    expect(at.slice(1).every((time, index) => time - (at[index] ?? 0) >= 60_000)).toBe(true);
  });

  it("halts on a conversation answered with 200 and a lock deep inside it", async () => {
    const gate = gateWith();
    await gate.request(`${GRAPHQL}/TweetDetail`, {}, answer(lockedConversationBody("invented")));
    expect(readHalt(root)).toMatchObject({ reason: HaltReason.Locked, status: 200 });
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toHaveLength(1);
  });

  it.each([
    // A directory where the state file belongs can't be written over.
    ["sync's state", () => mkdirSync(path.join(paths.state, "in-the-way"), { recursive: true })],
    [
      "the request record",
      () => {
        mkdirSync(paths.requests);
        chmodSync(paths.requests, 0o500);
      },
    ],
  ])("doesn't send a request it can't write to %s", async (_name, block) => {
    const gate = gateWith();
    block();

    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toEqual([]);
    expect(gate.stop?.reason).toBe(StopReason.Failed);
  });

  /** Answers, and by then a file stands where the archive belongs. */
  const answerUnarchived =
    (body?: string, status?: number) =>
    async (url: string): Promise<Response> => {
      writeFileSync(paths.archive, "a file where the archive belongs");
      return answer(body, status)(url);
    };

  it("stops the run when a response can't be archived", async () => {
    const gate = gateWith();
    await expect(gate.request(BOOKMARKS, {}, answerUnarchived())).rejects.toThrow(
      "could not be archived",
    );
    expect(gate.stop?.reason).toBe(StopReason.Failed);
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toHaveLength(1);
  });

  it("sends nothing once another process holds the lock", async () => {
    const gate = gateWith();
    lockHeld = false;
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toEqual([]);
    expect(gate.stop?.reason).toBe(StopReason.Failed);
  });

  it("halts on a lock answer and refuses everything after it", async () => {
    const gate = gateWith();
    const response = await gate.request(BOOKMARKS, {}, answer(LOCKED, 403));

    expect(response.status).toBe(403);
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
    expect(gate.stop?.reason).toBe(StopReason.Halted);
    await expect(gate.request(ACCOUNT_CHECK_URL, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toHaveLength(1);
  });

  it("halts on a lock answer that can't be archived", async () => {
    const gate = gateWith();
    await expect(gate.request(BOOKMARKS, {}, answerUnarchived(LOCKED, 403))).rejects.toThrow(
      GateRefusal,
    );
    expect(readHalt(root)?.reason).toBe(HaltReason.Locked);
    expect(gate.stop?.reason).toBe(StopReason.Halted);
  });

  it("follows no redirect, which would be a second request nothing counted", async () => {
    let asked: RequestInit | undefined;
    const response = await gateWith().request(BOOKMARKS, { method: "GET" }, async (_url, init) => {
      asked = init;
      return new Response("", { status: 302, headers: { location: "https://x.com/elsewhere" } });
    });
    expect(asked?.redirect).toBe("manual");
    expect(response.status).toBe(302);
  });

  it("refuses a retry once its purpose's own allowance is spent, and leaves others room", async () => {
    const gate = gateWith();
    let left = 1;
    const retry = async (): Promise<void> => {
      await gate.request(BOOKMARKS, {}, answer("", 404));
      left = 0;
      await gate.admitQueryIdScrape();
    };
    await expect(gate.during({ label: "a walk", requestsLeft: () => left }, retry)).rejects.toThrow(
      "no request left",
    );
    await gate.during({ label: "another read" }, () => gate.request(BOOKMARKS, {}, answer()));
    expect(readState(paths.state).requests).toHaveLength(2);
  });

  it("counts a query-ID scrape, and refuses one after a stop signal or a lost lock", async () => {
    await gateWith().admitQueryIdScrape();
    lockHeld = false;
    await expect(gateWith().admitQueryIdScrape()).rejects.toThrow("lock");
    lockHeld = true;
    stopping = true;
    await expect(gateWith().admitQueryIdScrape()).rejects.toThrow("signal");
    expect(readState(paths.state).requests.map((request) => request.operation)).toEqual([
      "QueryIds",
    ]);
  });

  it("doesn't halt on a 403 that names no lock and no authentication error", async () => {
    const gate = gateWith();
    await gate.request(
      BOOKMARKS,
      {},
      answer('{"errors":[{"code":200,"message":"Forbidden."}]}', 403),
    );
    expect(readHalt(root)).toBeUndefined();
    expect(gate.stop).toBeUndefined();
  });

  it("refuses every request while the halt is in force", async () => {
    await gateWith().request(BOOKMARKS, {}, answer(LOCKED, 403));
    const gate = gateWith();
    await expect(gate.request(ACCOUNT_CHECK_URL, {}, answer())).rejects.toThrow(GateRefusal);
    expect(gate.stop?.reason).toBe(StopReason.Halted);
    expect(sent).toHaveLength(1);
  });

  it("lets --resume send the account check through a halt, and nothing else", async () => {
    await gateWith().request(BOOKMARKS, {}, answer(LOCKED, 403));
    const gate = gateWith({ resume: true });

    await gate.request(ACCOUNT_CHECK_URL, {}, answer('{"screen_name":"invented_owner"}'));
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toEqual([BOOKMARKS, ACCOUNT_CHECK_URL]);
  });

  it("lets one home page past a halt, and no other kind of read", async () => {
    await gateWith().request(BOOKMARKS, {}, answer(LOCKED, 403));
    const HOME = `${GRAPHQL}/HomeTimeline`;
    const past = (url: string, times: number): Promise<unknown> => {
      const gate = gateWith({ rules: TIMELINES_RULES });
      const pass = { onSend: () => undefined, onNeverLeft: () => undefined };
      return gate.pastHalt(pass, async () => {
        for (const _ of Array.from({ length: times })) {
          await gate.request(url, {}, answer());
        }
      });
    };
    await expect(past(ACCOUNT_CHECK_URL, 1)).rejects.toThrow(GateRefusal);
    await expect(past(HOME, 2)).rejects.toThrow(GateRefusal);
    expect(sent).toEqual([BOOKMARKS, HOME]);
  });

  it("doesn't send a request when another process sets the halt while it waits its turn", async () => {
    const gate = new SyncGate({
      root,
      rules: SYNC_RULES,
      state: new SyncStateStore(paths.state, () => true),
      lock: { isHeld: () => true },
      cap: 300,
      accountCap: 5500,
      now: clock.now,
      sleep: async (ms) => {
        setHalt(root, {
          since: clock.now().toISOString(),
          reason: HaltReason.Locked,
          status: 403,
          operation: "SearchTimeline",
          detail: "",
        });
        await clock.sleep(ms);
      },
      random: () => 0,
      stopRequested: () => false,
      accountCheckWhileHalted: false,
    });
    await gate.request(BOOKMARKS, {}, answer());
    await expect(gate.request(BOOKMARKS, {}, answer())).rejects.toThrow(GateRefusal);
    expect(sent).toHaveLength(1);
    expect(gate.stop?.reason).toBe(StopReason.Halted);
  });

  it("keeps a 429's pause when the run died before recording which answer it was", async () => {
    const limited = async (): Promise<Response> =>
      new Response("", { status: 429, headers: { "retry-after": "600" } });
    await gateWith().request(BOOKMARKS, {}, limited);
    const state = readState(paths.state);
    const requests = state.requests.map((request) => ({ ...request, answered: undefined }));
    writeFileSync(paths.state, JSON.stringify({ ...state, requests }));
    await gateWith().request(BOOKMARKS, {}, answer());
    expect(clock.slept).toBeGreaterThanOrEqual(600_000);
  });

  it("ends the run when an answer can't be recorded, so nothing retries past it", async () => {
    const gate = gateWith();
    const send = async (): Promise<Response> => {
      rmSync(paths.state);
      mkdirSync(paths.state);
      return new Response("{}");
    };
    await expect(gate.request(BOOKMARKS, {}, send)).rejects.toThrow("could not be recorded");
    expect(gate.stop?.reason).toBe(StopReason.Failed);
  });

  it("waits for the reset when no quota is left, whatever the limit header says", async () => {
    const reset = Math.floor(clock.now().getTime() / 1000) + 600;
    const headers = { "x-rate-limit-remaining": "0", "x-rate-limit-reset": String(reset) };
    const gate = gateWith();
    await gate.request(BOOKMARKS, {}, async () => new Response("{}", { headers }));
    await gate.request(BOOKMARKS, {}, answer());
    expect(clock.slept).toBeGreaterThanOrEqual(600_000);
  });

  it("spaces two requests a minute apart", async () => {
    const gate = gateWith();
    await gate.request(BOOKMARKS, {}, answer());
    await gate.request(BOOKMARKS, {}, answer());
    expect(clock.slept).toBeGreaterThanOrEqual(60_000);
  });

  it.each(["x-rate-limit-reset", "retry-after"])(
    "keeps the pause a 429's %s asked for when a new run starts",
    async (header) => {
      const reset = Math.floor(clock.now().getTime() / 1000) + 600;
      const value = header === "retry-after" ? "600" : String(reset);
      const limited = async (): Promise<Response> =>
        new Response("", { status: 429, headers: { [header]: value } });
      await gateWith().request(BOOKMARKS, {}, limited);
      await gateWith().request(BOOKMARKS, {}, answer());
      expect(clock.slept).toBeGreaterThanOrEqual(600_000);
    },
  );

  it.each([200, 500])(
    "waits for the window to reset when under a quarter of the quota is left, after a %i",
    async (status) => {
      const gate = gateWith();
      const reset = Math.floor(clock.now().getTime() / 1000) + 600;
      await gate.request(
        BOOKMARKS,
        {},
        async () =>
          new Response("{}", {
            status,
            headers: {
              "x-rate-limit-limit": "500",
              "x-rate-limit-remaining": "100",
              "x-rate-limit-reset": String(reset),
            },
          }),
      );
      await gate.request(BOOKMARKS, {}, answer());
      expect(clock.slept).toBeGreaterThanOrEqual(600_000);
    },
  );
});

describe("what sync may send", () => {
  const READS = new Set([
    "Likes",
    "Bookmarks",
    "TweetDetail",
    "Following",
    "HomeTimeline",
    "HomeLatestTimeline",
  ]);
  const others = Object.keys(QUERY_IDS).filter((operation) => !READS.has(operation));

  it("knows every operation bird has, so the list below is the whole of it", () => {
    expect(others.length).toBeGreaterThan(10);
    expect(others).toContain("CreateTweet");
    expect(others).toContain("FavoriteTweet");
    expect(others).toContain("CreateBookmark");
  });

  it.each(others)("never sends %s, by GET or POST", (operation) => {
    const url = `${GRAPHQL}/${operation}`;
    expect(readKindOf(url, { method: "GET" })).toBeUndefined();
    expect(readKindOf(url, { method: "POST" })).toBeUndefined();
  });

  it.each([
    ["a follow", "https://x.com/i/api/1.1/friendships/create.json", "POST"],
    ["an unfollow", "https://x.com/i/api/1.1/friendships/destroy.json", "POST"],
    ["a direct message", "https://x.com/i/api/1.1/dm/new2.json", "POST"],
    ["a direct-message read", "https://x.com/i/api/1.1/dm/inbox_initial_state.json", "GET"],
    ["a status update", "https://x.com/i/api/1.1/statuses/update.json", "POST"],
    ["a media upload", "https://upload.twitter.com/i/media/upload.json", "POST"],
    ["a POST to the account settings", "https://x.com/i/api/account/settings.json", "POST"],
    ["a POST of the account check", ACCOUNT_CHECK_URL, "POST"],
    ["another account URL", "https://x.com/i/api/account/settings.json", "GET"],
    ["the followers by GraphQL, which answers 404", `${GRAPHQL}/Followers`, "GET"],
    ["a POST of a list page", `${GRAPHQL}/Bookmarks`, "POST"],
    ["a POST of a home page", `${GRAPHQL}/HomeTimeline`, "POST"],
    ["a DELETE", `${GRAPHQL}/Bookmarks`, "DELETE"],
    ["another host", "https://example.com/i/api/graphql/q/Bookmarks", "GET"],
    ["plain http", "http://x.com/i/api/graphql/q/Bookmarks", "GET"],
  ])("never sends %s", (_name, url, method) => {
    expect(readKindOf(url, { method })).toBeUndefined();
  });

  it.each([
    ["a list page", `${GRAPHQL}/Likes?variables=%7B%7D`, "GET", ReadKind.List],
    ["a conversation", `${GRAPHQL}/TweetDetail`, "GET", ReadKind.List],
    ["a conversation by POST", `${GRAPHQL}/TweetDetail`, "POST", ReadKind.List],
    ["the accounts followed", `${GRAPHQL}/Following`, "GET", ReadKind.List],
    ["the followers", FOLLOWERS, "GET", ReadKind.List],
    ["For You", `${GRAPHQL}/HomeTimeline`, "GET", ReadKind.Home],
    ["Following's page", `${GRAPHQL}/HomeLatestTimeline`, "GET", ReadKind.Home],
    ["the account check", ACCOUNT_CHECK_URL, "GET", ReadKind.AccountCheck],
  ])("sends %s", (_name, url, method, kind) => {
    expect(readKindOf(url, { method })).toBe(kind);
  });

  it.each([
    ["bird sync", SYNC_RULES, "HomeTimeline"],
    ["bird sync timelines", TIMELINES_RULES, "Likes"],
  ])("%s refuses the other's reads, and a write ends its run", async (_name, rules, other) => {
    const root = tempStore();
    const clock = new FakeClock();
    const gate = new SyncGate({
      root,
      rules,
      state: new SyncStateStore(storePaths(root).state, () => true),
      lock: { isHeld: () => true },
      cap: 300,
      accountCap: 5500,
      now: clock.now,
      sleep: clock.sleep,
      random: () => 0,
      stopRequested: () => false,
      accountCheckWhileHalted: false,
    });
    let sent = 0;
    const send = async (): Promise<Response> => {
      sent += 1;
      return new Response("{}");
    };
    await expect(gate.request(`${GRAPHQL}/${other}`, { method: "GET" }, send)).rejects.toThrow(
      GateRefusal,
    );
    expect(gate.stop).toBeUndefined();
    await expect(
      gate.request(`${GRAPHQL}/FavoriteTweet`, { method: "POST" }, send),
    ).rejects.toThrow(GateRefusal);
    expect(gate.stop?.reason).toBe(StopReason.Failed);
    expect(sent).toBe(0);
    expect(gate.sent).toBe(0);
    rmSync(root, { recursive: true, force: true });
  });
});
