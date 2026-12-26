import type { Command } from "commander";
import { parsePaginationFlags } from "../cli/pagination.js";
import type { CliContext } from "../cli/shared.js";
import { extractBookmarkFolderId } from "../lib/extract-bookmark-folder-id.js";
import { carryBookmarkedAt } from "../lib/timeline-instructions.js";
import { StatusKind } from "../lib/output.js";
import {
  addThreadMetadata,
  filterAuthorChain,
  filterAuthorOnly,
  filterFullChain,
  sortByCreatedAt,
} from "../lib/thread-filters.js";
import { TwitterClient } from "../lib/twitter-client.js";
import type { TweetData, TweetWithMeta } from "../lib/twitter-client-types.js";

export function registerBookmarksCommand(program: Command, ctx: CliContext): void {
  program
    .command("bookmarks")
    .description("Get your bookmarked tweets")
    .option("-n, --count <number>", "Number of bookmarks to fetch", "20")
    .option("--folder-id <id>", "Bookmark folder (collection) id")
    .option("--all", "Fetch all bookmarks (paged)")
    .option("--max-pages <number>", "Stop after N pages when using --all")
    .option("--cursor <string>", "Resume pagination from a cursor")
    .option("--expand-root-only", "Only expand threads when bookmarked tweet is root")
    .option("--author-chain", "Only include author self-reply chains connected to the bookmark")
    .option("--author-only", "Include all tweets from bookmarked tweet author in thread")
    .option("--full-chain-only", "Save entire reply chain connected to the bookmarked tweet")
    .option(
      "--include-ancestor-branches",
      "Include sibling branches for ancestors when using --full-chain-only",
    )
    .option("--include-parent", "Include direct parent tweet for non-root bookmarks")
    .option("--thread-meta", "Add metadata fields (isThread, threadPosition, etc.)")
    .option("--sort-chronological", "Sort output globally oldest -> newest")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .action(
      async (cmdOpts: {
        count?: string;
        json?: boolean;
        jsonFull?: boolean;
        folderId?: string;
        all?: boolean;
        maxPages?: string;
        cursor?: string;
        expandRootOnly?: boolean;
        authorChain?: boolean;
        authorOnly?: boolean;
        fullChainOnly?: boolean;
        includeAncestorBranches?: boolean;
        includeParent?: boolean;
        threadMeta?: boolean;
        sortChronological?: boolean;
      }) => {
        const opts = program.opts();
        const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
        const count = Number.parseInt(cmdOpts.count || "20", 10);

        const pagination = parsePaginationFlags(cmdOpts);
        if (!pagination.ok) {
          console.error(`${ctx.p(StatusKind.Err)}${pagination.error}`);
          process.exit(1);
        }
        const maxPages = pagination.maxPages;

        const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

        for (const warning of warnings) {
          console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
        }

        if (!cookies.authToken || !cookies.ct0) {
          console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
          process.exit(1);
        }

        const usePagination = pagination.usePagination;
        if (maxPages !== undefined && !usePagination) {
          console.error(`${ctx.p(StatusKind.Err)}--max-pages requires --all or --cursor.`);
          process.exit(1);
        }
        if (!usePagination && (!Number.isFinite(count) || count <= 0)) {
          console.error(`${ctx.p(StatusKind.Err)}Invalid --count. Expected a positive integer.`);
          process.exit(1);
        }

        const client = new TwitterClient({ cookies, timeoutMs });
        const folderId = cmdOpts.folderId ? extractBookmarkFolderId(cmdOpts.folderId) : null;
        if (cmdOpts.folderId && !folderId) {
          console.error(
            `${ctx.p(StatusKind.Err)}Invalid --folder-id. Expected numeric ID or https://x.com/i/bookmarks/<id>.`,
          );
          process.exit(1);
        }
        const includeRaw = cmdOpts.jsonFull ?? false;
        const timelineOptions = { includeRaw };
        const paginationOptions = { includeRaw, maxPages, cursor: pagination.cursor };
        const result = folderId
          ? usePagination
            ? await client.getAllBookmarkFolderTimeline(folderId, paginationOptions)
            : await client.getBookmarkFolderTimeline(folderId, count, timelineOptions)
          : usePagination
            ? await client.getAllBookmarks(paginationOptions)
            : await client.getBookmarks(count, timelineOptions);

        if (!result.success) {
          console.error(`${ctx.p(StatusKind.Err)}Failed to fetch bookmarks: ${result.error}`);
          process.exit(1);
        }

        if (cmdOpts.authorChain && (cmdOpts.authorOnly || cmdOpts.fullChainOnly)) {
          console.error(
            `${ctx.p(StatusKind.Warn)}--author-chain already limits to the connected self-reply chain; ` +
              "other chain filters are redundant.",
          );
        }
        if (cmdOpts.includeAncestorBranches && !cmdOpts.fullChainOnly) {
          console.error(
            `${ctx.p(StatusKind.Warn)}--include-ancestor-branches only applies with --full-chain-only.`,
          );
        }

        const bookmarks = result.tweets;
        if (!bookmarks || bookmarks.length === 0) {
          const emptyMessage = folderId ? "No bookmarks found in folder." : "No bookmarks found.";
          const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
          ctx.printTweetsResult(result, { json: isJson, usePagination, emptyMessage });
          return;
        }

        const expandedResults: TweetData[] = [];
        const threadCache = new Map<string, TweetData[]>();
        const includeMeta = Boolean(cmdOpts.threadMeta);
        const includeParent = Boolean(cmdOpts.includeParent);
        const expandRootOnly = Boolean(cmdOpts.expandRootOnly);
        const filterAuthorChainFlag = Boolean(cmdOpts.authorChain);
        const filterAuthorOnlyFlag = Boolean(cmdOpts.authorOnly);
        const filterFullChainFlag = Boolean(cmdOpts.fullChainOnly);
        const includeAncestorBranches =
          Boolean(cmdOpts.includeAncestorBranches) && filterFullChainFlag;
        const useChronologicalSort = Boolean(cmdOpts.sortChronological);

        const shouldAttemptExpand =
          expandRootOnly || filterAuthorChainFlag || filterAuthorOnlyFlag || filterFullChainFlag;
        const shouldFetchThread = shouldAttemptExpand || includeMeta;

        const fetchThread = async (tweet: TweetData): Promise<TweetData[] | null> => {
          const cachedKey = tweet.conversationId ?? tweet.id;
          const cached = threadCache.get(cachedKey);
          if (cached) {
            return cached;
          }

          const threadResult = await client.getThread(tweet.id, { includeRaw });
          if (!threadResult.success) {
            console.error(
              `${ctx.p(StatusKind.Warn)}Failed to expand thread for ${tweet.id}: ${threadResult.error ?? "Unknown error"}`,
            );
            return null;
          }
          if (!threadResult.tweets) {
            console.error(`${ctx.p(StatusKind.Warn)}No thread tweets returned for ${tweet.id}.`);
            return null;
          }

          const rootKey = threadResult.tweets[0]?.conversationId ?? cachedKey;
          threadCache.set(rootKey, threadResult.tweets);
          return threadResult.tweets;
        };

        const expandBookmark = (
          bookmark: TweetData,
          isRoot: boolean,
          threadTweets: TweetData[] | null,
        ): TweetData[] => {
          if (!shouldAttemptExpand || (expandRootOnly && !isRoot) || !threadTweets) {
            return [bookmark];
          }
          if (filterAuthorChainFlag) {
            return filterAuthorChain(threadTweets, bookmark);
          }
          const chainTweets = filterFullChainFlag
            ? filterFullChain(threadTweets, bookmark, { includeAncestorBranches })
            : threadTweets;
          return filterAuthorOnlyFlag ? filterAuthorOnly(chainTweets, bookmark) : chainTweets;
        };

        const delayBetweenExpansionsMs = 1000;

        // Threads are fetched one bookmark at a time, with a pause between fetches.
        for (const [index, bookmark] of bookmarks.entries()) {
          const isRoot = !bookmark.inReplyToStatusId;
          const fetchesThread = shouldFetchThread && (!expandRootOnly || isRoot || includeMeta);
          if (fetchesThread && index > 0) {
            await Bun.sleep(delayBetweenExpansionsMs);
          }
          const threadTweets = fetchesThread ? await fetchThread(bookmark) : null;
          // Thread fetches parse without save times; put this bookmark's back on its own copy only.
          const outputTweets = expandBookmark(bookmark, isRoot, threadTweets).map((tweet) =>
            tweet.id === bookmark.id && bookmark.bookmarkedAt
              ? { ...tweet, bookmarkedAt: bookmark.bookmarkedAt }
              : tweet,
          );

          if (includeParent && bookmark.inReplyToStatusId) {
            const alreadyIncluded = outputTweets.some(
              (tweet) => tweet.id === bookmark.inReplyToStatusId,
            );
            if (!alreadyIncluded) {
              const parentFromThread = threadTweets?.find(
                (tweet) => tweet.id === bookmark.inReplyToStatusId,
              );
              if (parentFromThread) {
                expandedResults.push(parentFromThread);
              } else {
                const parentResult = await client.getTweet(bookmark.inReplyToStatusId, {
                  includeRaw,
                });
                if (parentResult.success && parentResult.tweet) {
                  expandedResults.push(parentResult.tweet);
                }
              }
            }
          }

          expandedResults.push(...outputTweets);
        }

        const finalResults: Array<TweetData | TweetWithMeta> = includeMeta
          ? expandedResults.map((tweet) =>
              addThreadMetadata(
                tweet,
                threadCache.get(tweet.conversationId ?? tweet.id) ?? [tweet],
              ),
            )
          : expandedResults;

        // Each id keeps the position of its first occurrence and the value of its last, with the
        // save time of whichever copy carries one.
        const dedupedTweets = Array.from(
          new Map(carryBookmarkedAt(finalResults).map((tweet) => [tweet.id, tweet])).values(),
        );
        const uniqueTweets = useChronologicalSort ? sortByCreatedAt(dedupedTweets) : dedupedTweets;

        const emptyMessage = folderId ? "No bookmarks found in folder." : "No bookmarks found.";
        const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
        ctx.printTweetsResult(
          { tweets: uniqueTweets, nextCursor: result.nextCursor },
          { json: isJson, usePagination, emptyMessage },
        );
      },
    );
}
