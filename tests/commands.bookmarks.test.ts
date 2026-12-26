import { afterEach, describe, expect, it, vi } from "bun:test";
import { Command } from "commander";
import { registerBookmarksCommand } from "../src/commands/bookmarks.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import type { TweetData } from "../src/lib/twitter-client-types.js";
import { cliContext } from "./cli-fixtures.js";

afterEach(() => {
  vi.restoreAllMocks();
});

describe("bookmarks command", () => {
  it("requires --all or --cursor when --max-pages is provided", async () => {
    const program = new Command();
    const ctx = cliContext({
      resolveTimeoutFromOptions: () => undefined,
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
    });

    registerBookmarksCommand(program, ctx);
    const exitSpy = vi.spyOn(process, "exit").mockImplementation((code?: number) => {
      throw new Error(`exit ${code}`);
    });
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);

    try {
      await expect(
        program.parseAsync(["node", "bird", "bookmarks", "--max-pages", "2"]),
      ).rejects.toThrow("exit 1");
      expect(errorSpy).toHaveBeenCalledWith(
        expect.stringContaining("--max-pages requires --all or --cursor"),
      );
    } finally {
      exitSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it("keeps each bookmark's save time through thread expansion, and none on context tweets", async () => {
    const author = { username: "alice", name: "Alice" };
    const root: TweetData = {
      id: "root",
      text: "saved root",
      author,
      conversationId: "root",
      bookmarkedAt: "2026-11-01T00:00:00.000Z",
    };
    const reply: TweetData = {
      id: "reply",
      text: "saved reply",
      author,
      conversationId: "root",
      inReplyToStatusId: "root",
      bookmarkedAt: "2026-11-02T00:00:00.000Z",
    };
    const context: TweetData = {
      id: "context",
      text: "unsaved context",
      author,
      conversationId: "root",
      inReplyToStatusId: "reply",
    };
    const undated = ({ bookmarkedAt: _saved, ...tweet }: TweetData): TweetData => tweet;
    const printTweetsResult = vi.fn();
    const ctx = cliContext({
      resolveTimeoutFromOptions: () => undefined,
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
      printTweetsResult,
    });
    vi.spyOn(TwitterClient.prototype, "getBookmarks").mockResolvedValue({
      success: true,
      tweets: [root, reply],
    });
    vi.spyOn(TwitterClient.prototype, "getThread").mockResolvedValue({
      success: true,
      tweets: [undated(root), undated(reply), context],
    });
    vi.spyOn(Bun, "sleep").mockResolvedValue(undefined);

    const program = new Command();
    registerBookmarksCommand(program, ctx);
    await program.parseAsync(["node", "bird", "bookmarks", "--author-chain", "--json"]);

    const printed: TweetData[] = printTweetsResult.mock.calls[0]?.[0].tweets ?? [];
    expect(printed.map((tweet) => [tweet.id, tweet.bookmarkedAt])).toEqual([
      ["root", root.bookmarkedAt],
      ["reply", reply.bookmarkedAt],
      ["context", undefined],
    ]);
  });
});
