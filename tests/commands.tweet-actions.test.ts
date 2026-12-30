import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { rmSync } from "node:fs";
import { Command } from "commander";
import { registerTweetActionCommands } from "../src/commands/tweet-actions.js";
import { HaltReason, readHalt } from "../src/lib/halt.js";
import { useStoreDir } from "../src/lib/store/location.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { cliContext } from "./cli-fixtures.js";
import { tempStore } from "./sync-fixtures.js";

const context = cliContext({
  resolveTimeoutFromOptions: () => undefined,
  resolveCredentialsFromOptions: async () => ({
    cookies: { authToken: "auth", ct0: "ct0", cookieHeader: "auth=auth; ct0=ct0", source: null },
    warnings: [],
  }),
  extractTweetId: (input: string) => input,
  p: () => "",
});

const COMMANDS = [
  {
    name: "like",
    operation: "FavoriteTweet",
    result: "favorite_tweet",
    done: "Liked",
    failed: "Failed to like",
  },
  {
    name: "unlike",
    operation: "UnfavoriteTweet",
    result: "unfavorite_tweet",
    done: "Unliked",
    failed: "Failed to unlike",
  },
  {
    name: "unbookmark",
    operation: "DeleteBookmark",
    result: "tweet_bookmark_delete",
    done: "Removed bookmark for",
    failed: "Failed to remove bookmark for",
  },
];

/** What a run of the command printed, sent and exited with, X giving each request `answer`. */
async function run(args: string[], answer: () => Response) {
  const sent: string[] = [];
  const handler = async (input: string | URL | Request): Promise<Response> => {
    sent.push(input instanceof Request ? input.url : input.toString());
    return answer();
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: globalThis.fetch.preconnect }),
  );
  const [out, err]: [string[], string[]] = [[], []];
  vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => void err.push(line));
  let exit = 0;
  vi.spyOn(process, "exit").mockImplementation((code?: number) => {
    exit = code ?? 0;
    throw new Error("exit");
  });
  const program = new Command();
  registerTweetActionCommands(program, context);
  await program.parseAsync(["node", "bird", ...args]).catch((error: unknown) => {
    if (!(error instanceof Error && error.message === "exit")) throw error;
  });
  return { sent, out, err, exit };
}

beforeEach(() => {
  Object.defineProperty(TwitterClient.prototype, "getQueryId", {
    configurable: true,
    value: async () => "query-id",
  });
});

afterEach(() => {
  Reflect.deleteProperty(TwitterClient.prototype, "getQueryId");
  vi.restoreAllMocks();
});

describe.each(COMMANDS)("$name", ({ name, operation, result, done, failed }) => {
  it("says so once X took it, in one request a tweet", async () => {
    const { sent, out, err, exit } = await run([name, "1", "2"], () =>
      Response.json({ data: { [result]: "Done" } }),
    );
    expect(out).toEqual([`${done} 1`, `${done} 2`]);
    expect(err).toEqual([]);
    expect(exit).toBe(0);
    expect(sent).toHaveLength(2);
    for (const url of sent) expect(url).toEndWith(`/query-id/${operation}`);
  });

  it.each([
    {
      answer: { errors: [{ message: "Your account is temporarily locked.", code: 326 }] },
      why: "Your account is temporarily locked.",
    },
    { answer: { data: {} }, why: `${operation}: response names no result` },
    { answer: { data: { [result]: null } }, why: `${operation}: response names no result` },
    { answer: {}, why: `${operation}: response names no result` },
  ])("fails, saying why, on $answer", async ({ answer, why }) => {
    const { sent, out, err, exit } = await run([name, "1"], () => Response.json(answer));
    expect(out).toEqual([]);
    expect(err).toEqual([`${failed} 1: ${why}`]);
    expect(exit).toBe(1);
    expect(sent).toHaveLength(1);
  });

  it.each([
    { reason: HaltReason.Locked, code: 326 },
    { reason: HaltReason.Auth, code: 32 },
  ])("halts the account on code $code, and sends nothing for the next tweet", async (halt) => {
    const root = tempStore();
    useStoreDir(root);
    try {
      const { sent, err, exit } = await run([name, "1", "2"], () =>
        Response.json({ errors: [{ message: "invented", code: halt.code }] }),
      );
      expect(readHalt(root)).toMatchObject({ reason: halt.reason, operation });
      expect(sent).toHaveLength(1);
      expect(err).toContain(`${failed} 1: invented`);
      expect(err.at(-1)).toStartWith(`${failed} 2: bird: the account is halted since `);
      expect(exit).toBe(1);
    } finally {
      useStoreDir(null);
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("fails on an error status and on a body that isn't JSON", async () => {
    const refused = await run([name, "1"], () => new Response("Forbidden", { status: 403 }));
    expect(refused.err).toEqual([`${failed} 1: HTTP 403: Forbidden`]);
    expect(refused.exit).toBe(1);
    const unreadable = await run([name, "1"], () => new Response("<html>"));
    expect(unreadable.err).toEqual([`${failed} 1: ${operation}: response body is not valid JSON`]);
    expect(unreadable.exit).toBe(1);
  });
});

describe("a tweet already as asked", () => {
  it.each([
    ["like", { message: "You have already favorited this status.", code: 139 }],
    ["like", { message: "Authorization: You have already favorited this status." }],
    ["unlike", { message: "No status found with that ID.", code: 144 }],
    ["unlike", { message: "Tweet not found in actor's favorites" }],
  ])("counts as taken: %s, %o", async (name, error) => {
    const { out, exit } = await run([name, "1"], () => Response.json({ errors: [error] }));
    expect(out).toHaveLength(1);
    expect(exit).toBe(0);
  });

  it("doesn't, beside another error or for the opposite command", async () => {
    const already = { message: "You have already favorited this status.", code: 139 };
    const locked = { message: "Your account is temporarily locked.", code: 326 };
    const beside = await run(["like", "1"], () => Response.json({ errors: [already, locked] }));
    expect(beside.exit).toBe(1);
    const opposite = await run(["unlike", "1"], () => Response.json({ errors: [already] }));
    expect(opposite.exit).toBe(1);
  });
});
