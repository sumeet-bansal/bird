import { afterEach, describe, expect, it, vi } from "bun:test";
import { Command } from "commander";
import { registerFollowCommands } from "../src/commands/follow.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { cliContext } from "./cli-fixtures.js";

const baseCtx = cliContext({
  resolveTimeoutFromOptions: () => undefined,
  resolveCredentialsFromOptions: async () => ({
    cookies: { authToken: "auth", ct0: "ct0", cookieHeader: "auth=auth; ct0=ct0", source: null },
    warnings: [],
  }),
  p: () => "",
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("follow commands", () => {
  it("prefers username lookup for numeric handles", async () => {
    const program = new Command();
    registerFollowCommands(program, baseCtx);

    const lookupSpy = vi.spyOn(TwitterClient.prototype, "getUserIdByUsername").mockResolvedValue({
      success: true,
      userId: "999",
      username: "12345",
    });
    const followSpy = vi
      .spyOn(TwitterClient.prototype, "follow")
      .mockResolvedValue({ success: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await program.parseAsync(["node", "bird", "follow", "12345"]);

    expect(lookupSpy).toHaveBeenCalledWith("12345");
    expect(followSpy).toHaveBeenCalledWith("999");
  });

  it("falls back to numeric user IDs when lookup fails", async () => {
    const program = new Command();
    registerFollowCommands(program, baseCtx);

    vi.spyOn(TwitterClient.prototype, "getUserIdByUsername").mockResolvedValue({
      success: false,
      error: "User not found",
    });
    const followSpy = vi
      .spyOn(TwitterClient.prototype, "follow")
      .mockResolvedValue({ success: true });
    vi.spyOn(console, "log").mockImplementation(() => undefined);

    await program.parseAsync(["node", "bird", "follow", "12345"]);

    expect(followSpy).toHaveBeenCalledWith("12345");
  });
});
