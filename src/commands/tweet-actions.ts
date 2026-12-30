import type { Command } from "commander";
import type { CliContext } from "../cli/shared.js";
import { StatusKind } from "../lib/output.js";
import { TwitterClient } from "../lib/twitter-client.js";
import type { BookmarkMutationResult } from "../lib/twitter-client-types.js";

/** A command that does one thing to each tweet it is given. */
interface TweetActionCommand {
  name: string;
  description: string;
  argument: string;
  run: (client: TwitterClient, tweetId: string) => Promise<BookmarkMutationResult>;
  /** What a line says before the tweet's ID once X accepted, and when it didn't. */
  done: string;
  failed: string;
}

const TWEET_ACTION_COMMANDS: TweetActionCommand[] = [
  {
    name: "unbookmark",
    description: "Remove bookmarked tweets",
    argument: "Tweet IDs or URLs to remove from bookmarks",
    run: (client, tweetId) => client.unbookmark(tweetId),
    done: "Removed bookmark for",
    failed: "Failed to remove bookmark for",
  },
  {
    name: "like",
    description: "Like tweets",
    argument: "Tweet IDs or URLs to like",
    run: (client, tweetId) => client.like(tweetId),
    done: "Liked",
    failed: "Failed to like",
  },
  {
    name: "unlike",
    description: "Remove likes from tweets",
    argument: "Tweet IDs or URLs to unlike",
    run: (client, tweetId) => client.unlike(tweetId),
    done: "Unliked",
    failed: "Failed to unlike",
  },
];

export function registerTweetActionCommands(program: Command, ctx: CliContext): void {
  for (const { name, description, argument, run, done, failed } of TWEET_ACTION_COMMANDS) {
    program
      .command(name)
      .description(description)
      .argument("<tweet-id-or-url...>", argument)
      .action(async (tweetIdOrUrls: string[]) => {
        const opts = program.opts();
        const timeoutMs = ctx.resolveTimeoutFromOptions(opts);

        const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

        for (const warning of warnings) {
          console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
        }

        if (!cookies.authToken || !cookies.ct0) {
          console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
          process.exit(1);
        }

        const client = new TwitterClient({ cookies, timeoutMs });
        let failures = 0;

        for (const input of tweetIdOrUrls) {
          const tweetId = ctx.extractTweetId(input);
          const result = await run(client, tweetId);
          if (result.success) {
            console.log(`${ctx.p(StatusKind.Ok)}${done} ${tweetId}`);
          } else {
            failures += 1;
            console.error(`${ctx.p(StatusKind.Err)}${failed} ${tweetId}: ${result.error}`);
          }
        }

        if (failures > 0) {
          process.exit(1);
        }
      });
  }
}
