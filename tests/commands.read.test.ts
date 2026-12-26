import { describe, expect, it, vi } from "bun:test";
import { Command } from "commander";
import { registerReadCommands } from "../src/commands/read.js";
import { ReadFailureKind } from "../src/lib/tweet-read-failure.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import type { TweetData } from "../src/lib/twitter-client-types.js";
import { cliContext } from "./cli-fixtures.js";

describe("replies command", () => {
  const createMockContext = () =>
    cliContext({
      resolveTimeoutFromOptions: () => undefined,
      resolveQuoteDepthFromOptions: () => 1,
      extractTweetId: (input: string) => input,
      resolveCredentialsFromOptions: async () => ({
        cookies: {
          authToken: "auth",
          ct0: "ct0",
          cookieHeader: "auth=auth; ct0=ct0",
          source: null,
        },
        warnings: [],
      }),
      p: () => "",
      printTweets: () => undefined,
      printTweetsResult: () => undefined,
    });

  it("uses pagination when --max-pages is provided", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const pagedSpy = vi
      .spyOn(TwitterClient.prototype, "getRepliesPaged")
      .mockResolvedValue({ success: true, tweets: [], nextCursor: undefined });
    const unpagedSpy = vi
      .spyOn(TwitterClient.prototype, "getReplies")
      .mockResolvedValue({ success: true, tweets: [] });

    try {
      await program.parseAsync(["node", "bird", "replies", "123", "--max-pages", "2", "--json"]);
      expect(pagedSpy).toHaveBeenCalledTimes(1);
      expect(unpagedSpy).toHaveBeenCalledTimes(0);
    } finally {
      pagedSpy.mockRestore();
      unpagedSpy.mockRestore();
    }
  });

  it("validates --max-pages is a positive integer", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        program.parseAsync(["node", "bird", "replies", "123", "--all", "--max-pages", "-1"]),
      ).rejects.toThrow("exit 1");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid --max-pages"));
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("validates --delay is a non-negative integer", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        program.parseAsync(["node", "bird", "replies", "123", "--all", "--delay", "-100"]),
      ).rejects.toThrow("exit 1");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid --delay"));
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("thread command", () => {
  const createMockContext = () =>
    cliContext({
      resolveTimeoutFromOptions: () => undefined,
      resolveQuoteDepthFromOptions: () => 1,
      extractTweetId: (input: string) => input,
      resolveCredentialsFromOptions: async () => ({
        cookies: {
          authToken: "auth",
          ct0: "ct0",
          cookieHeader: "auth=auth; ct0=ct0",
          source: null,
        },
        warnings: [],
      }),
      p: () => "",
      printTweets: () => undefined,
      printTweetsResult: () => undefined,
    });

  it("uses pagination when --max-pages is provided", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const pagedSpy = vi
      .spyOn(TwitterClient.prototype, "getThreadPaged")
      .mockResolvedValue({ success: true, tweets: [], nextCursor: undefined });
    const unpagedSpy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [] });

    try {
      await program.parseAsync(["node", "bird", "thread", "123", "--max-pages", "2", "--json"]);
      expect(pagedSpy).toHaveBeenCalledTimes(1);
      expect(unpagedSpy).toHaveBeenCalledTimes(0);
    } finally {
      pagedSpy.mockRestore();
      unpagedSpy.mockRestore();
    }
  });

  it("validates --max-pages is a positive integer", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        program.parseAsync(["node", "bird", "thread", "123", "--all", "--max-pages", "0"]),
      ).rejects.toThrow("exit 1");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid --max-pages"));
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("validates --delay is a non-negative integer", async () => {
    const program = new Command();
    registerReadCommands(program, createMockContext());

    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        program.parseAsync(["node", "bird", "thread", "123", "--all", "--delay", "abc"]),
      ).rejects.toThrow("exit 1");
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Invalid --delay"));
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("thread command filter flags", () => {
  const makeTweet = (id: string, username: string, inReplyToStatusId?: string): TweetData => ({
    id,
    text: `tweet ${id}`,
    author: { username, name: username },
    createdAt: `2020-01-0${id}T00:00:00Z`,
    conversationId: "1",
    inReplyToStatusId,
  });

  // Conversation: alice:1 -> alice:2 -> bob:3 -> alice:4, alice:5 (reply to 2)
  const threadTweets: TweetData[] = [
    makeTweet("1", "alice"),
    makeTweet("2", "alice", "1"),
    makeTweet("3", "bob", "2"),
    makeTweet("4", "alice", "3"),
    makeTweet("5", "alice", "2"),
  ];

  const createMockContext = () => {
    const printTweetsResultFn = vi.fn();
    return {
      ctx: cliContext({
        resolveTimeoutFromOptions: () => undefined,
        resolveQuoteDepthFromOptions: () => 1,
        extractTweetId: (input: string) => input,
        resolveCredentialsFromOptions: async () => ({
          cookies: {
            authToken: "auth",
            ct0: "ct0",
            cookieHeader: "auth=auth; ct0=ct0",
            source: null,
          },
          warnings: [],
        }),
        p: (type: string) => `[${type}] `,
        printTweets: () => undefined,
        printTweetsResult: printTweetsResultFn,
      }),
      printTweetsResultFn,
    };
  };

  it("--author-chain filters to connected self-reply chain", async () => {
    const { ctx, printTweetsResultFn } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });

    try {
      await program.parseAsync(["node", "bird", "thread", "2", "--author-chain", "--json"]);
      expect(printTweetsResultFn).toHaveBeenCalledTimes(1);
      const printed = printTweetsResultFn.mock.calls[0]?.[0].tweets as TweetData[];
      const ids = printed.map((t) => t.id);
      // anchor=2, walk up to 1 (alice), walk down to 5 (alice reply to 2); 3 is bob, 4 replies to bob
      expect(ids).toEqual(["1", "2", "5"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("--author-only filters to all tweets by focal author", async () => {
    const { ctx, printTweetsResultFn } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });

    try {
      await program.parseAsync(["node", "bird", "thread", "1", "--author-only", "--json"]);
      expect(printTweetsResultFn).toHaveBeenCalledTimes(1);
      const printed = printTweetsResultFn.mock.calls[0]?.[0].tweets as TweetData[];
      const ids = printed.map((t) => t.id);
      expect(ids).toEqual(["1", "2", "4", "5"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("--rooted-thread keeps connected subtree through focal tweet", async () => {
    const { ctx, printTweetsResultFn } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });

    try {
      // Focal tweet = 3 (bob's reply to 2): ancestors = 2, 1; descendants = 4
      await program.parseAsync(["node", "bird", "thread", "3", "--rooted-thread", "--json"]);
      expect(printTweetsResultFn).toHaveBeenCalledTimes(1);
      const printed = printTweetsResultFn.mock.calls[0]?.[0].tweets as TweetData[];
      const ids = printed.map((t) => t.id);
      expect(ids).toEqual(["1", "2", "3", "4"]);
    } finally {
      spy.mockRestore();
    }
  });

  it("--thread-meta adds metadata fields", async () => {
    const { ctx, printTweetsResultFn } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });

    try {
      await program.parseAsync(["node", "bird", "thread", "1", "--thread-meta", "--json"]);
      expect(printTweetsResultFn).toHaveBeenCalledTimes(1);
      const printed = printTweetsResultFn.mock.calls[0]?.[0].tweets;
      expect(printed[0]).toHaveProperty("isThread");
      expect(printed[0]).toHaveProperty("threadPosition");
      expect(printed[0]).toHaveProperty("hasSelfReplies");
      expect(printed[0]).toHaveProperty("threadRootId");
    } finally {
      spy.mockRestore();
    }
  });

  it("--author-chain with --author-only emits redundancy warning", async () => {
    const { ctx } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await program.parseAsync([
        "node",
        "bird",
        "thread",
        "1",
        "--author-chain",
        "--author-only",
        "--json",
      ]);
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("other filter flags are redundant"),
      );
    } finally {
      spy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("warns when focal tweet not found in results", async () => {
    const { ctx } = createMockContext();
    const program = new Command();
    registerReadCommands(program, ctx);

    const spy = vi
      .spyOn(TwitterClient.prototype, "getThread")
      .mockResolvedValue({ success: true, tweets: [...threadTweets] });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      // '999' doesn't exist in threadTweets
      await program.parseAsync(["node", "bird", "thread", "999", "--author-chain", "--json"]);
      expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining("Focal tweet 999 not found"));
    } finally {
      spy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});

describe("read command failures under --json", () => {
  const context = (authToken: string | null) =>
    cliContext({
      resolveTimeoutFromOptions: () => undefined,
      resolveQuoteDepthFromOptions: () => 1,
      extractTweetId: (input: string) => input,
      resolveCredentialsFromOptions: async () => ({
        cookies: { authToken, ct0: "ct0", cookieHeader: "auth=x; ct0=ct0", source: null },
        warnings: [],
      }),
      p: () => "",
    });

  async function run(
    authToken: string | null,
    flag?: string,
  ): Promise<{ stdout: string; stderr: string; exit: string }> {
    const program = new Command();
    registerReadCommands(program, context(authToken));
    vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const exit = await program
        .parseAsync(["node", "bird", "read", "123", ...(flag ? [flag] : [])])
        .then(
          () => "none",
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
      return {
        stdout: logSpy.mock.calls.flat().join("\n"),
        stderr: errorSpy.mock.calls.flat().join("\n"),
        exit,
      };
    } finally {
      vi.restoreAllMocks();
    }
  }

  it.each(["--json", "--json-full"])(
    "prints the failure object on stdout with %s",
    async (flag) => {
      vi.spyOn(TwitterClient.prototype, "getTweet").mockResolvedValue({
        success: false,
        error: "This Post was deleted by the Post author.",
        failure: {
          kind: ReadFailureKind.NotFound,
          reason: "Deleted",
          status: 200,
          message: "This Post was deleted by the Post author.",
        },
      });
      const { stdout, stderr, exit } = await run("auth", flag);
      expect(JSON.parse(stdout)).toEqual({
        error: {
          kind: "not_found",
          reason: "Deleted",
          status: 200,
          message: "This Post was deleted by the Post author.",
        },
      });
      expect(stderr).toContain("Failed to read tweet");
      expect(exit).toBe("exit 1");
    },
  );

  it("prints an auth failure when credentials are missing", async () => {
    const { stdout, exit } = await run(null, "--json");
    expect(JSON.parse(stdout)).toEqual({
      error: { kind: "auth", reason: null, status: null, message: "Missing required credentials" },
    });
    expect(exit).toBe("exit 1");
  });

  it("keeps stdout empty on failure without --json", async () => {
    const { stdout, stderr, exit } = await run(null);
    expect(stderr).toContain("Missing required credentials");
    expect(stdout).toBe("");
    expect(exit).toBe("exit 1");
  });
});
