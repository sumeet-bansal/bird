import { describe, expect, it, vi } from "bun:test";
import { Command } from "commander";
import { registerBookmarksCommand } from "../src/commands/bookmarks.js";
import { cliContext } from "./cli-fixtures.js";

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
});
