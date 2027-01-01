import type { Command } from "commander";
import { parsePaginationFlags } from "../cli/pagination.js";
import type { CliContext } from "../cli/shared.js";
import { formatStatsLine, StatusKind } from "../lib/output.js";
import {
  addThreadMetadata,
  filterAuthorChain,
  filterAuthorOnly,
  filterFullChain,
} from "../lib/thread-filters.js";
import { TwitterClient } from "../lib/twitter-client.js";
import {
  isVerdictOnTweet,
  ReadFailureKind,
  type TweetReadFailure,
} from "../lib/tweet-read-failure.js";
import type { TweetData, TweetWithMeta } from "../lib/twitter-client-types.js";

/** A failure as JSON output gives it, absent fields as null. */
function failureFields({ kind, reason, status, message }: TweetReadFailure) {
  return { kind, reason: reason ?? null, status: status ?? null, message };
}

/** `read --json`'s failure document: one object on stdout, so callers can branch on `kind`. */
export function readFailureJson(failure: TweetReadFailure): string {
  return JSON.stringify({ error: failureFields(failure) }, null, 2);
}

const TWEET_ID = /^\d+$/;

export function registerReadCommands(program: Command, ctx: CliContext): void {
  program
    .command("read")
    .description("Read/fetch a tweet by ID or URL")
    .argument("<tweet-id-or-url>", "Tweet ID or URL to read")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .action(async (tweetIdOrUrl: string, cmdOpts: { json?: boolean; jsonFull?: boolean }) => {
      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);

      const tweetId = ctx.extractTweetId(tweetIdOrUrl);

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        if (cmdOpts.json || cmdOpts.jsonFull) {
          console.log(
            readFailureJson({
              kind: ReadFailureKind.Auth,
              message: "Missing required credentials",
            }),
          );
        }
        console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
        process.exit(1);
      }

      const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
      const includeRaw = cmdOpts.jsonFull ?? false;
      const result = await client.getTweet(tweetId, { includeRaw });

      if (result.success && result.tweet) {
        if (cmdOpts.json || cmdOpts.jsonFull) {
          console.log(JSON.stringify(result.tweet, null, 2));
        } else {
          ctx.printTweets([result.tweet], { showSeparator: false });
          console.log(formatStatsLine(result.tweet, ctx.getOutput()));
        }
      } else {
        if ((cmdOpts.json || cmdOpts.jsonFull) && result.failure) {
          console.log(readFailureJson(result.failure));
        }
        console.error(`${ctx.p(StatusKind.Err)}Failed to read tweet: ${result.error}`);
        process.exit(1);
      }
    });

  program
    .command("read-many")
    .description("Read many tweets by ID or URL, one request for each 100")
    .argument("<tweet-id-or-url...>", "Tweet IDs or URLs to read")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .action(async (tweetIdsOrUrls: string[], cmdOpts: { json?: boolean; jsonFull?: boolean }) => {
      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);

      const tweetIds = tweetIdsOrUrls.map((input) => ctx.extractTweetId(input));
      const invalid = tweetIds.filter((id) => !TWEET_ID.test(id));
      if (invalid.length > 0) {
        console.error(`${ctx.p(StatusKind.Err)}Not a tweet ID or URL: ${invalid.join(", ")}`);
        process.exit(1);
      }

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
        process.exit(1);
      }

      const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
      const includeRaw = cmdOpts.jsonFull ?? false;
      const { tweets, failures } = await client.getTweets(tweetIds, { includeRaw });

      if (cmdOpts.json || cmdOpts.jsonFull) {
        const failed = failures.map(({ id, ...failure }) => ({ id, ...failureFields(failure) }));
        console.log(JSON.stringify({ tweets, failures: failed }, null, 2));
      } else {
        ctx.printTweets(tweets);
      }
      for (const { id, message } of failures) {
        console.error(`${ctx.p(StatusKind.Err)}Failed to read ${id}: ${message}`);
      }
      if (!failures.every(({ kind }) => isVerdictOnTweet(kind))) {
        process.exit(1);
      }
    });

  program
    .command("replies")
    .description("List replies to a tweet (by ID or URL)")
    .argument("<tweet-id-or-url>", "Tweet ID or URL")
    .option("--all", "Fetch all replies (paged)")
    .option("--max-pages <number>", "Fetch N pages (implies pagination)")
    .option("--delay <ms>", "Delay in ms between page fetches", "1000")
    .option("--cursor <string>", "Resume pagination from a cursor")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .action(
      async (
        tweetIdOrUrl: string,
        cmdOpts: {
          all?: boolean;
          maxPages?: string;
          delay?: string;
          cursor?: string;
          json?: boolean;
          jsonFull?: boolean;
        },
      ) => {
        const opts = program.opts();
        const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
        const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);
        const tweetId = ctx.extractTweetId(tweetIdOrUrl);

        const pagination = parsePaginationFlags(cmdOpts, {
          maxPagesImpliesPagination: true,
          includeDelay: true,
        });
        if (!pagination.ok) {
          console.error(`${ctx.p(StatusKind.Err)}${pagination.error}`);
          process.exit(1);
        }

        const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

        for (const warning of warnings) {
          console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
        }

        if (!cookies.authToken || !cookies.ct0) {
          console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
          process.exit(1);
        }

        const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
        const includeRaw = cmdOpts.jsonFull ?? false;

        const result = pagination.usePagination
          ? await client.getRepliesPaged(tweetId, {
              includeRaw,
              maxPages: pagination.maxPages,
              cursor: pagination.cursor,
              pageDelayMs: pagination.pageDelayMs,
            })
          : await client.getReplies(tweetId, { includeRaw });

        const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
        if (result.tweets) {
          ctx.printTweetsResult(result, {
            json: isJson,
            usePagination: pagination.usePagination,
            emptyMessage: "No replies found.",
          });

          // Show pagination hint if there's more
          if (result.nextCursor && !isJson) {
            console.error(
              `${ctx.p(StatusKind.Info)}More replies available. Use --cursor "${result.nextCursor}" to continue.`,
            );
          }
        }

        if (!result.success) {
          console.error(`${ctx.p(StatusKind.Err)}Failed to fetch replies: ${result.error}`);
          process.exit(1);
        }
      },
    );

  program
    .command("thread")
    .description("Show the full conversation thread containing the tweet")
    .argument("<tweet-id-or-url>", "Tweet ID or URL")
    .option("--all", "Fetch all thread tweets (paged)")
    .option("--max-pages <number>", "Fetch N pages (implies pagination)")
    .option("--delay <ms>", "Delay in ms between page fetches", "1000")
    .option("--cursor <string>", "Resume pagination from a cursor")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .option(
      "--author-chain",
      "Filter to the connected self-reply chain anchored at the focal tweet",
    )
    .option("--author-only", "Include all tweets from the focal tweet author")
    .option(
      "--rooted-thread",
      "Keep the full reply chain from root through the focal tweet and its descendants",
    )
    .option(
      "--thread-meta",
      "Add thread metadata fields (isThread, threadPosition, hasSelfReplies, threadRootId)",
    )
    .action(
      async (
        tweetIdOrUrl: string,
        cmdOpts: {
          all?: boolean;
          maxPages?: string;
          delay?: string;
          cursor?: string;
          json?: boolean;
          jsonFull?: boolean;
          authorChain?: boolean;
          authorOnly?: boolean;
          rootedThread?: boolean;
          threadMeta?: boolean;
        },
      ) => {
        const opts = program.opts();
        const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
        const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);
        const tweetId = ctx.extractTweetId(tweetIdOrUrl);

        const pagination = parsePaginationFlags(cmdOpts, {
          maxPagesImpliesPagination: true,
          includeDelay: true,
        });
        if (!pagination.ok) {
          console.error(`${ctx.p(StatusKind.Err)}${pagination.error}`);
          process.exit(1);
        }

        const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

        for (const warning of warnings) {
          console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
        }

        if (!cookies.authToken || !cookies.ct0) {
          console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
          process.exit(1);
        }

        const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
        const includeRaw = cmdOpts.jsonFull ?? false;

        const result = pagination.usePagination
          ? await client.getThreadPaged(tweetId, {
              includeRaw,
              maxPages: pagination.maxPages,
              cursor: pagination.cursor,
              pageDelayMs: pagination.pageDelayMs,
            })
          : await client.getThread(tweetId, { includeRaw });

        // --- Thread filter flags ---
        const useAuthorChain = Boolean(cmdOpts.authorChain);
        const useAuthorOnly = Boolean(cmdOpts.authorOnly);
        const useRootedThread = Boolean(cmdOpts.rootedThread);
        const useThreadMeta = Boolean(cmdOpts.threadMeta);

        if (useAuthorChain && (useAuthorOnly || useRootedThread)) {
          console.error(
            `${ctx.p(StatusKind.Warn)}--author-chain already limits to the connected self-reply chain; ` +
              "other filter flags are redundant.",
          );
        }
        if (useRootedThread && useAuthorOnly && !useAuthorChain) {
          console.error(
            `${ctx.p(StatusKind.Warn)}--rooted-thread and --author-only are both active; ` +
              "--rooted-thread will run first, --author-only will then filter its output.",
          );
        }

        const allConversationTweets: TweetData[] = result.tweets ?? [];
        const filtersActive = useAuthorChain || useAuthorOnly || useRootedThread;
        const focalTweet = filtersActive
          ? allConversationTweets.find((t) => t.id === tweetId)
          : undefined;
        if (filtersActive && !focalTweet) {
          console.error(
            `${ctx.p(StatusKind.Warn)}Focal tweet ${tweetId} not found in thread results; filter flags have no effect.`,
          );
        }

        const filterFromFocal = (focal: TweetData): TweetData[] => {
          if (useAuthorChain) {
            return filterAuthorChain(allConversationTweets, focal);
          }
          const rootedTweets = useRootedThread
            ? filterFullChain(allConversationTweets, focal)
            : allConversationTweets;
          return useAuthorOnly ? filterAuthorOnly(rootedTweets, focal) : rootedTweets;
        };
        const filteredTweets = focalTweet ? filterFromFocal(focalTweet) : allConversationTweets;

        const finalTweets: Array<TweetData | TweetWithMeta> = useThreadMeta
          ? filteredTweets.map((tweet) => addThreadMetadata(tweet, allConversationTweets))
          : filteredTweets;
        // --- End thread filter flags ---

        const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
        if (result.tweets) {
          ctx.printTweetsResult(
            { tweets: finalTweets, nextCursor: result.nextCursor },
            {
              json: isJson,
              usePagination: pagination.usePagination,
              emptyMessage: "No thread tweets found.",
            },
          );

          // Show pagination hint if there's more
          if (result.nextCursor && !isJson) {
            console.error(
              `${ctx.p(StatusKind.Info)}More thread tweets available. Use --cursor "${result.nextCursor}" to continue.`,
            );
          }
        }

        if (!result.success) {
          console.error(`${ctx.p(StatusKind.Err)}Failed to fetch thread: ${result.error}`);
          process.exit(1);
        }
      },
    );
}
