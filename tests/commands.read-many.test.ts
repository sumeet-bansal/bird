import { afterEach, describe, expect, it, vi } from "bun:test";
import { createProgram } from "../src/cli/program.js";
import { createCliContext } from "../src/cli/shared.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { tombstoneResult, tweetResult, wrapped } from "./store-fixtures.js";

const CREDENTIALS = ["--auth-token", "invented", "--ct0", "invented"];

/** The variables a request carried in its URL. */
function variablesOf(url: string): { tweetIds: string[]; withBirdwatchNotes: boolean } {
  return JSON.parse(new URL(url).searchParams.get("variables") ?? "{}");
}

/** A `TweetResultsByRestIds` answer: one slot for each id, in the order asked. */
function slots(ids: string[], results: Record<string, unknown> = {}): Response {
  const answered = ids.map((id) => {
    const result = id in results ? results[id] : tweetResult({ id });
    return result === undefined ? {} : { result };
  });
  return Response.json({ data: { tweetResult: answered } });
}

/** Runs `bird read-many` with X answering each request through `answer`. */
async function run(args: string[], answer: (ids: string[], request: number) => Response) {
  const sent: string[][] = [];
  const handler = async (input: string | URL | Request): Promise<Response> => {
    const { tweetIds: ids, withBirdwatchNotes } = variablesOf(
      input instanceof Request ? input.url : String(input),
    );
    expect(withBirdwatchNotes).toBe(true);
    sent.push(ids);
    return answer(ids, sent.length);
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(handler, { preconnect: globalThis.fetch.preconnect }),
  );
  Object.defineProperty(TwitterClient.prototype, "sleep", {
    configurable: true,
    value: async () => undefined,
  });
  const [out, err]: [string[], string[]] = [[], []];
  vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
  vi.spyOn(console, "error").mockImplementation((line: string) => void err.push(line));
  let exit = 0;
  vi.spyOn(process, "exit").mockImplementation((code?: number) => {
    exit = code ?? 0;
    throw new Error("exit");
  });
  const argv = [...CREDENTIALS, "read-many", ...args];
  await createProgram(createCliContext(argv))
    .parseAsync(["node", "bird", ...argv])
    .catch((error: unknown) => {
      if (!(error instanceof Error && error.message === "exit")) throw error;
    });
  return { sent, stdout: out.join("\n"), stderr: err.join("\n"), exit };
}

afterEach(() => {
  Reflect.deleteProperty(TwitterClient.prototype, "sleep");
  vi.restoreAllMocks();
});

describe("read-many", () => {
  it("reads every tweet in one request, in the order asked, with the raw notes fields", async () => {
    const quoted = tweetResult({ id: "40", extra: { has_birdwatch_notes: true } });
    const noted = { has_birdwatch_notes: true, birdwatch_pivot: { note: { rest_id: "77" } } };
    const { sent, stdout, exit } = await run(
      ["30", "https://x.com/invented/status/10", "20", "30", "--json-full"],
      (ids) =>
        slots(ids, {
          "30": tweetResult({ id: "30", quoted, extra: noted }),
          "20": wrapped(tweetResult({ id: "20" })),
        }),
    );
    expect(sent).toEqual([["30", "10", "20"]]);
    const printed = JSON.parse(stdout);
    expect(printed.failures).toEqual([]);
    expect(printed.tweets.map((tweet: { id: string }) => tweet.id)).toEqual(["30", "10", "20"]);
    expect(printed.tweets[0]).toMatchObject({
      text: "invented text 30",
      _raw: noted,
      quotedTweet: { id: "40", _raw: { has_birdwatch_notes: true } },
    });
    expect(exit).toBe(0);
  });

  it("names the tweets X has none of or withholds, and still succeeds", async () => {
    const { stdout, stderr, exit } = await run(["1", "2", "3", "4", "--json"], (ids) =>
      slots(ids, {
        "1": undefined,
        "2": { __typename: "TweetUnavailable", reason: "Suspended" },
        "3": tombstoneResult("This Post was deleted by the Post author. Learn more"),
      }),
    );
    const printed = JSON.parse(stdout);
    expect(printed.tweets.map((tweet: { id: string }) => tweet.id)).toEqual(["4"]);
    expect(printed.failures).toMatchObject([
      { id: "1", kind: "not_found", reason: "Missing", status: 200 },
      { id: "2", kind: "unavailable", reason: "Suspended", status: 200 },
      { id: "3", kind: "not_found", reason: "Deleted", status: 200 },
    ]);
    expect(stderr).toContain("Failed to read 2: Tweet is unavailable");
    expect(exit).toBe(0);
  });

  it("fails only the tweet whose answer can't be read", async () => {
    const { stdout, exit } = await run(["1", "2", "3", "--json"], (ids) =>
      slots(ids, { "1": { rest_id: 1 }, "2": tweetResult({ id: "99" }) }),
    );
    const printed = JSON.parse(stdout);
    expect(printed.tweets.map((tweet: { id: string }) => tweet.id)).toEqual(["3"]);
    expect(printed.failures).toMatchObject([
      { id: "1", kind: "parse" },
      { id: "2", kind: "parse" },
    ]);
    expect(exit).toBe(1);
  });

  it("calls a tweet missing only when its slot is empty and no other slot holds it", async () => {
    const { stdout, exit } = await run(["1", "2", "3", "4", "--json"], (ids) =>
      slots(ids, {
        "1": undefined,
        "2": null,
        "3": undefined,
        "4": tweetResult({ id: "4", quoted: tweetResult({ id: "3" }) }),
      }),
    );
    expect(JSON.parse(stdout).failures).toMatchObject([
      { id: "1", kind: "not_found" },
      { id: "2", kind: "parse" },
      { id: "3", kind: "parse" },
    ]);
    expect(exit).toBe(1);
  });

  it("calls no tweet missing when an answer lacks one of its slots", async () => {
    const { stdout, exit } = await run(["1", "2", "--json"], () => slots(["2"]));
    const printed = JSON.parse(stdout);
    expect(printed.tweets).toEqual([]);
    expect(printed.failures).toMatchObject([
      { id: "1", kind: "parse" },
      { id: "2", kind: "parse" },
    ]);
    expect(exit).toBe(1);
  });

  it("sends one request for each 100 ids and stops at the first that fails", async () => {
    const ids = Array.from({ length: 250 }, (_, index) => String(1000 + index));
    const { sent, stdout, exit } = await run([...ids, "--json"], (asked, request) =>
      request === 1 ? slots(asked) : new Response("", { status: 429 }),
    );
    expect(sent).toEqual([ids.slice(0, 100), ids.slice(100, 200)]);
    const printed = JSON.parse(stdout);
    expect(printed.tweets.map((tweet: { id: string }) => tweet.id)).toEqual(ids.slice(0, 100));
    expect(printed.failures.map((failure: { id: string }) => failure.id)).toEqual(ids.slice(100));
    expect(printed.failures.at(-1)).toMatchObject({ kind: "rate_limited", status: 429 });
    expect(exit).toBe(1);
  });

  it("sends nothing when an argument is no tweet", async () => {
    const { sent, stderr, exit } = await run(["1", "invented-word"], (ids) => slots(ids));
    expect(sent).toEqual([]);
    expect(stderr).toContain("Not a tweet ID or URL: invented-word");
    expect(exit).toBe(1);
  });
});
