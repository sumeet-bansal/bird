import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import { range } from "es-toolkit";
import { accountGate } from "../src/lib/request-gate.js";
import { writeArchiveEntry } from "../src/lib/response-archive.js";
import { type StorePaths, storePaths, useStoreDir } from "../src/lib/store/location.js";
import { readRequestDay, recordRequest } from "../src/lib/store/request-record.js";
import { accountRequests } from "../src/lib/sync/account-requests.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { tempStore } from "./sync-fixtures.js";
import { asFetch, validCookies } from "./twitter-client-fixtures.js";

const HOUR_MS = 60 * 60 * 1000;
const NOW = new Date("2026-03-02T12:00:00.000Z");
const hoursAgo = (hours: number): Date => new Date(NOW.getTime() - hours * HOUR_MS);

let root: string;
let paths: StorePaths;

beforeEach(() => {
  root = tempStore();
  paths = storePaths(root);
});

afterEach(() => {
  mock.restore();
  useStoreDir(null);
  rmSync(root, { recursive: true, force: true });
});

/** Every line of the record, whatever day it is on. */
function recordedLines(): string[] {
  return existsSync(paths.requests)
    ? readdirSync(paths.requests)
        .toSorted()
        .flatMap((file) => readFileSync(path.join(paths.requests, file), "utf8").split("\n"))
        .filter((line) => line !== "")
    : [];
}

describe("the request record, for every command but sync", () => {
  /** What the record held as each request went out. */
  let atSend: number[];
  let answer: () => Promise<Response>;
  const client = (): TwitterClient =>
    new TwitterClient({
      cookies: validCookies,
      fetch: asFetch(
        mock(() => {
          atSend.push(recordedLines().length);
          return answer();
        }),
      ),
    });

  beforeEach(() => {
    useStoreDir(root);
    atSend = [];
    answer = async () => new Response("{}", { status: 500 });
  });

  it("holds each request before it is sent, answered or not, private pages by name alone", async () => {
    await client().getDmConversation("1000000000000000001-1000000000000000002");
    await client().checkAccount();
    answer = () => Promise.reject(new Error("timed out"));
    await client().getHomeTimeline(1);
    await accountGate.admitQueryIdScrape();

    const lines = recordedLines();
    expect(atSend).toEqual(range(1, lines.length));
    expect(new Set(lines.map((line) => JSON.parse(line).operation))).toEqual(
      new Set(["dm-conversation", "verify-credentials-json", "HomeTimeline", "QueryIds"]),
    );
    for (const line of lines) {
      expect(Object.keys(JSON.parse(line))).toEqual(["at", "operation"]);
    }
  });

  it("refuses a request that can't be written to it, saying so", async () => {
    writeFileSync(paths.requests, "a file where the record belongs");
    const result = await client().getHomeTimeline(1);
    expect(result.success ? "" : result.error).toContain("request not sent, because it can't be");
    await expect(accountGate.admitQueryIdScrape()).rejects.toThrow("request not sent");
    expect(atSend).toEqual([]);
  });
});

describe("the request record's files", () => {
  it("lose and tear no line when 20 processes append at once", async () => {
    const [writers, each] = [20, 100];
    const go = path.join(root, "go");
    // Every writer waits for the same file, so none has finished before the last has started.
    const code = `
      import { existsSync, writeFileSync } from "node:fs";
      import { recordRequest } from ${JSON.stringify(path.resolve(import.meta.dir, "../src/lib/store/request-record.ts"))};
      const [name, requests, go] = process.argv.slice(1);
      writeFileSync(go + name, "");
      while (!existsSync(go)) await Bun.sleep(1);
      for (let n = 0; n < ${each}; n += 1) {
        recordRequest(requests, name + "x".repeat(n), new Date(${NOW.getTime()} + n));
      }`;
    const names = range(writers).map((n) => `Writer${n}-`);
    const running = names.map((name) =>
      Bun.spawn([process.execPath, "-e", code, name, paths.requests, go], { stderr: "inherit" }),
    );
    try {
      while (!names.every((name) => existsSync(go + name))) {
        await Bun.sleep(5);
      }
      writeFileSync(go, "");
      expect(await Promise.all(running.map((writer) => writer.exited))).toEqual(names.map(() => 0));
    } finally {
      // Only a test that failed or timed out leaves any running.
      for (const writer of running) {
        writer.kill();
      }
    }

    const written = names.flatMap((name) => range(each).map((n) => name + "x".repeat(n)));
    const read = readRequestDay(paths.requests, NOW).map(({ operation }) => operation);
    expect(read.toSorted()).toEqual(written.toSorted());
  }, 60_000);

  it("are removed by the next writer once their day is more than two days back", () => {
    for (const days of [4, 3, 2, 1]) {
      recordRequest(paths.requests, "Likes", hoursAgo(24 * days));
    }
    writeFileSync(path.join(paths.requests, "notes.txt"), "not a day of the record");
    recordRequest(paths.requests, "Likes", NOW);
    expect(readdirSync(paths.requests).toSorted()).toEqual([
      "2026-02-28.jsonl",
      "2026-03-01.jsonl",
      "2026-03-02.jsonl",
      "notes.txt",
    ]);
  });
});

describe("the account's requests of the last 24 hours", () => {
  const own = (hours: number, id: string, operation = "Likes") => ({
    id,
    at: hoursAgo(hours).toISOString(),
    operation,
    purpose: "invented",
  });
  const archived = (hours: number, id: string, url: string): void => {
    writeArchiveEntry(
      paths.archive,
      {
        archivedAt: hoursAgo(hours).toISOString(),
        method: "GET",
        url,
        status: 200,
        rateLimit: {},
        body: "{}",
      },
      id,
    );
  };
  const graphql = (operation: string): string => `https://x.com/i/api/graphql/q/${operation}`;

  it("count sync's own once and leave out what is older", () => {
    for (const hours of [25, 23, 2, 1]) {
      recordRequest(paths.requests, "Likes", hoursAgo(hours));
    }
    recordRequest(paths.requests, "dm-inbox-initial-state-json", hoursAgo(1));
    expect(accountRequests(paths, [own(25, "0000000a"), own(2, "0000000b")], NOW)).toEqual({
      total: 4,
      others: { Likes: 2, "dm-inbox-initial-state-json": 1 },
    });
  });

  it("count a line that can't be read, and both requests of one a cut-short write joined", () => {
    recordRequest(paths.requests, "Likes", hoursAgo(2));
    const today = path.join(paths.requests, "2026-03-02.jsonl");
    const whole = JSON.stringify({ at: hoursAgo(1).toISOString(), operation: "Likes" });
    appendFileSync(today, `{"at":"2026-03-02T1${whole}\n\0\0\0\n`);
    expect(accountRequests(paths, [], NOW)).toEqual({
      total: 4,
      others: { Likes: 1, unreadable: 3 },
    });
  });

  it("can't be counted when the record can't be read", () => {
    mkdirSync(path.join(paths.requests, "2026-03-02.jsonl"), { recursive: true });
    expect(() => accountRequests(paths, [], NOW)).toThrow();
  });

  it("come from the archive for the hours before the record began, and only for those", () => {
    archived(25, "00000001", graphql("SearchTimeline"));
    archived(20, "00000002", graphql("SearchTimeline"));
    archived(10, "00000003", graphql("Likes"));
    archived(9, "00000004", "https://cdn.syndication.twimg.com/tweet-result?id=1");
    // Sync's own: one answer the archive holds, and one request that got none.
    const requests = [own(10, "00000003"), own(8, "00000005")];
    const before = { total: 3, others: { SearchTimeline: 1 } };
    expect(accountRequests(paths, requests, NOW)).toEqual(before);

    // From its first line on, the record alone counts: this response's request is in it.
    recordRequest(paths.requests, "HomeTimeline", hoursAgo(5));
    archived(4.99, "00000006", graphql("HomeTimeline"));
    expect(accountRequests(paths, requests, NOW)).toEqual({
      total: 4,
      others: { SearchTimeline: 1, HomeTimeline: 1 },
    });
  });
});
