import type { Command } from "commander";
import { z } from "zod";
import { timelineIntervals } from "../cli/config.js";
import type { CliContext } from "../cli/shared.js";
import { describeHalt, readHalt } from "../lib/halt.js";
import { HomePage, homePageTitle } from "../lib/home-page.js";
import { StatusKind } from "../lib/output.js";
import { sleep } from "../lib/sleep.js";
import { storeDir, storePaths } from "../lib/store/location.js";
import { exitCodeOf, SyncOutcome } from "../lib/sync/outcome.js";
import { type SyncedHomeEnvironment, SyncedOutcome, syncedTweets } from "../lib/synced-home.js";
import { TwitterClient } from "../lib/twitter-client.js";

/** The exit code of `--synced` when the timelines job left no recent read. */
const STALE_EXIT_CODE = 7;

const SinceSchema = z.iso.datetime({ offset: true });

type HomeFlags = {
  count?: string;
  following?: boolean;
  synced?: boolean;
  since?: string;
  json?: boolean;
  jsonFull?: boolean;
};

export function registerHomeCommand(
  program: Command,
  ctx: CliContext,
  env: SyncedHomeEnvironment = { now: () => new Date(), sleep },
): void {
  const fail = (message: string, exitCode = 1): never => {
    console.error(`${ctx.p(StatusKind.Err)}${message}`);
    process.exit(exitCode);
  };

  /**
   * Prints what the timelines job recorded. Returns false, having printed nothing, on a machine
   * whose config doesn't turn that job on, where `--synced` fetches as `home` does.
   */
  const printSynced = async (
    page: HomePage,
    since: Date | undefined,
    flags: HomeFlags,
  ): Promise<boolean> => {
    const root = storeDir();
    const everyMinutes = timelineIntervals(ctx.config)?.[page];
    if (!root || everyMinutes === undefined) {
      const halt = root ? readHalt(root) : undefined;
      return halt ? fail(`bird: ${describeHalt(halt)}`, exitCodeOf(SyncOutcome.Halted)) : false;
    }
    const paths = storePaths(root);
    const includeRaw = flags.jsonFull ?? false;
    const answer = await syncedTweets({ paths, page, everyMinutes, since, includeRaw }, env).catch(
      (error: unknown) =>
        fail(
          `Failed to read the synced timeline: ${error instanceof Error ? error.message : String(error)}`,
        ),
    );
    switch (answer.outcome) {
      case SyncedOutcome.Halted:
        return fail(`bird: ${answer.why}`, exitCodeOf(SyncOutcome.Halted));
      case SyncedOutcome.Stale:
        return fail(`bird: ${answer.why}`, STALE_EXIT_CODE);
      case SyncedOutcome.Read:
        ctx.printTweets(answer.tweets, {
          json: Boolean(flags.json || flags.jsonFull),
          emptyMessage: `No ${homePageTitle(page)} read has finished since ${since?.toISOString()}.`,
        });
        return true;
    }
  };

  program
    .command("home")
    .description('Get your home timeline ("For You" feed)')
    .option(
      "-n, --count <number>",
      "Number of tweets to fetch; accepted with --synced, where it has no effect",
      "20",
    )
    .option("--following", 'Get "Following" feed (chronological) instead of "For You"')
    .option(
      "--synced",
      "Print the last read `bird sync timelines` made, whole, asking Twitter for nothing; on a machine whose config doesn't turn `sync.timelines` on, fetch as usual",
    )
    .option(
      "--since <time>",
      "With --synced: print every read that finished after this ISO 8601 time, oldest first, a tweet once for each read that showed it",
    )
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .addHelpText(
      "after",
      () =>
        `\n${ctx.colors.section("With --synced")}\n${ctx.colors.muted(
          "  Exits 5 while the account is halted, and 7 when the page's last read is one and a half of\n  its intervals old, and at least 15 minutes, and no new one finishes within 45 seconds.\n  Neither fetches.",
        )}`,
    )
    .action(async (cmdOpts: HomeFlags) => {
      const page = cmdOpts.following ? HomePage.Following : HomePage.ForYou;
      if (cmdOpts.since !== undefined && !cmdOpts.synced) {
        fail("--since needs --synced.");
      }
      if (cmdOpts.since !== undefined && !SinceSchema.safeParse(cmdOpts.since).success) {
        fail(
          "Invalid --since. Expected an ISO 8601 time with its zone, such as 2026-01-31T09:30:00Z.",
        );
      }
      const since = cmdOpts.since === undefined ? undefined : new Date(cmdOpts.since);
      if (cmdOpts.synced) {
        const printed = await printSynced(page, since, cmdOpts);
        if (printed) {
          return;
        }
      }

      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const count = Number.parseInt(cmdOpts.count || "20", 10);

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        fail("Missing required credentials");
      }

      if (!Number.isFinite(count) || count <= 0) {
        fail("Invalid --count. Expected a positive integer.");
      }

      const client = new TwitterClient({ cookies, timeoutMs });
      const includeRaw = cmdOpts.jsonFull ?? false;

      const result = cmdOpts.following
        ? await client.getHomeLatestTimeline(count, { includeRaw })
        : await client.getHomeTimeline(count, { includeRaw });

      if (result.success) {
        const emptyMessage = `No tweets found in ${homePageTitle(page)} timeline.`;
        const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
        ctx.printTweets(result.tweets, { json: isJson, emptyMessage });
      } else {
        fail(`Failed to fetch home timeline: ${result.error}`);
      }
    });
}
