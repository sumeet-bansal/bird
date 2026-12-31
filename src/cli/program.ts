import { Command } from "commander";
import { registerBookmarksCommand } from "../commands/bookmarks.js";
import { registerCapturePageCommand } from "../commands/capture-page.js";
import { registerCheckCommand } from "../commands/check.js";
import { registerDmCommands } from "../commands/dms.js";
import { registerFollowCommands } from "../commands/follow.js";
import { registerHelpCommand } from "../commands/help.js";
import { registerHomeCommand } from "../commands/home.js";
import { registerListsCommand } from "../commands/lists.js";
import { registerNewsCommand } from "../commands/news.js";
import { registerPostCommands } from "../commands/post.js";
import { registerQueryIdsCommand } from "../commands/query-ids.js";
import { registerReadCommands } from "../commands/read.js";
import { registerSearchCommands } from "../commands/search.js";
import { registerSyncCommand } from "../commands/sync.js";
import { registerTweetActionCommands } from "../commands/tweet-actions.js";
import { registerUserTweetsCommand } from "../commands/user-tweets.js";
import { registerUserCommands } from "../commands/users.js";
import { describeHalt, readHalt } from "../lib/halt.js";
import { StatusKind } from "../lib/output.js";
import { storeDir } from "../lib/store/location.js";
import { exitCodeOf, SyncOutcome } from "../lib/sync/outcome.js";
import { getCliVersion } from "../lib/version.js";
import { collectCookieSource } from "./config.js";
import type { CliContext } from "./shared.js";

export const KNOWN_COMMANDS = new Set([
  "tweet",
  "reply",
  "query-ids",
  "read",
  "replies",
  "thread",
  "search",
  "mentions",
  "bookmarks",
  "unbookmark",
  "like",
  "unlike",
  "follow",
  "unfollow",
  "following",
  "followers",
  "likes",
  "capture-page",
  "sync",
  "lists",
  "list-timeline",
  "home",
  "user-tweets",
  "news",
  "trending",
  "help",
  "whoami",
  "check",
  "dms",
  "dm",
]);

/**
 * Whether a command sends nothing with the account's session, so the halt doesn't apply to it.
 * `sync` applies the halt itself: its `--status` reads the store and `--resume` clears the halt.
 * It also reports a config that can't be read itself, as its one JSON line.
 */
function ignoresHalt(command: Command): boolean {
  const name = command.name();
  return (
    name === "help" ||
    name === "check" ||
    name === "sync" ||
    (name === "query-ids" && command.opts<{ fresh?: boolean }>().fresh !== true)
  );
}

/**
 * Whether a command refuses on the halt itself, saying more than the shared line does: `home
 * --synced` adds how old its last read is.
 */
function answersHaltItself(command: Command): boolean {
  return command.name() === "home" && command.opts<{ synced?: boolean }>().synced === true;
}

export function createProgram(ctx: CliContext): Command {
  const program: Command = new Command();

  program.configureHelp({
    showGlobalOptions: true,
    styleTitle: (t) => ctx.colors.section(t),
    styleUsage: (t) => ctx.colors.description(t),
    styleCommandText: (t) => ctx.colors.command(t),
    styleCommandDescription: (t) => ctx.colors.muted(t),
    styleOptionTerm: (t) => ctx.colors.option(t),
    styleOptionText: (t) => ctx.colors.option(t),
    styleOptionDescription: (t) => ctx.colors.muted(t),
    styleArgumentTerm: (t) => ctx.colors.argument(t),
    styleArgumentText: (t) => ctx.colors.argument(t),
    styleArgumentDescription: (t) => ctx.colors.muted(t),
    styleSubcommandTerm: (t) => ctx.colors.command(t),
    styleSubcommandText: (t) => ctx.colors.command(t),
    styleSubcommandDescription: (t) => ctx.colors.muted(t),
    styleDescriptionText: (t) => ctx.colors.muted(t),
  });

  const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

  program.addHelpText(
    "beforeAll",
    () =>
      `${ctx.colors.banner("bird")} ${ctx.colors.muted(getCliVersion())} ${ctx.colors.subtitle(
        "— fast X CLI for tweeting, replying, and reading",
      )}`,
  );

  program
    .name("bird")
    .description("Post tweets and replies via Twitter/X GraphQL API")
    .version(getCliVersion());

  const formatExample = (command: string, description: string): string =>
    `${ctx.colors.command(`  ${command}`)}\n${ctx.colors.muted(`    ${description}`)}`;

  program.addHelpText(
    "afterAll",
    () =>
      `\n${ctx.colors.section("Examples")}\n${[
        formatExample("bird whoami", "Show the logged-in account via GraphQL cookies"),
        formatExample(
          "bird --firefox-profile default-release whoami",
          "Use Firefox profile cookies",
        ),
        formatExample('bird tweet "hello from bird"', "Send a tweet"),
        formatExample(
          "bird 1234567890123456789 --json",
          "Read a tweet (ID or URL shorthand for `read`) and print JSON",
        ),
      ].join("\n\n")}\n\n${ctx.colors.section("Shortcuts")}\n${[
        formatExample(
          "bird <tweet-id-or-url> [--json]",
          "Shorthand for `bird read <tweet-id-or-url>`",
        ),
      ].join("\n\n")}\n\n${ctx.colors.section("JSON Output")}\n${ctx.colors.muted(
        `  Add ${ctx.colors.option("--json")} to: read, replies, thread, search, mentions, bookmarks, likes, following, followers, about, lists, list-timeline, user-tweets, query-ids, dms, dm, profile`,
      )}\n${ctx.colors.muted(
        `  Add ${ctx.colors.option("--json-full")} to include raw API response in ${ctx.colors.argument("_raw")} field (tweet commands only)`,
      )}\n${ctx.colors.muted(`  (Run ${ctx.colors.command("bird <command> --help")} to see per-command flags.)`)}`,
  );

  program.addHelpText(
    "afterAll",
    () =>
      `\n\n${ctx.colors.section("Config")}\n${ctx.colors.muted(
        `  Reads ${ctx.colors.argument("~/.config/bird/config.json5")} and ${ctx.colors.argument("./.birdrc.json5")} (JSON5)`,
      )}\n${ctx.colors.muted(
        `  Supports: chromeProfile, chromeProfileDir, firefoxProfile, cookieSource, cookieTimeoutMs, timeoutMs, quoteDepth, storeDir, sync`,
      )}\n\n${ctx.colors.section("Env")}\n${ctx.colors.muted(
        `  ${ctx.colors.option("NO_COLOR")}, ${ctx.colors.option("BIRD_TIMEOUT_MS")}, ${ctx.colors.option("BIRD_COOKIE_TIMEOUT_MS")}, ${ctx.colors.option("BIRD_QUOTE_DEPTH")}, ${ctx.colors.option("BIRD_ARCHIVE_DIR")}`,
      )}`,
  );

  program
    .option("--auth-token <token>", "Twitter auth_token cookie")
    .option("--ct0 <token>", "Twitter ct0 cookie")
    .option(
      "--chrome-profile <name>",
      "Chrome profile name for cookie extraction",
      ctx.config.chromeProfile,
    )
    .option(
      "--chrome-profile-dir <path>",
      "Chrome/Chromium profile directory or cookie DB path for cookie extraction",
      ctx.config.chromeProfileDir,
    )
    .option(
      "--firefox-profile <name>",
      "Firefox profile name for cookie extraction",
      ctx.config.firefoxProfile,
    )
    .option(
      "--cookie-timeout <ms>",
      "Cookie extraction timeout in milliseconds (keychain/OS helpers)",
    )
    .option(
      "--cookie-source <source>",
      "Cookie source for browser cookie extraction (repeatable)",
      collectCookieSource,
    )
    .option("--media <path>", "Attach media file (repeatable, up to 4 images or 1 video)", collect)
    .option("--alt <text>", "Alt text for the corresponding --media (repeatable)", collect)
    .option("--timeout <ms>", "Request timeout in milliseconds")
    .option("--quote-depth <depth>", "Max quoted tweet depth (default: 1; 0 disables)")
    .option("--plain", "Plain output (stable, no emoji, no color)")
    .option("--no-emoji", "Disable emoji output")
    .option("--no-color", "Disable ANSI colors (or set NO_COLOR)");

  program.hook("preAction", (_thisCommand, actionCommand) => {
    ctx.applyOutputFromCommand(actionCommand);
    // Without its config a command can't know which store holds the halt and the request count.
    if (ctx.configError !== undefined && !ignoresHalt(actionCommand)) {
      console.error(`${ctx.p(StatusKind.Err)}bird: ${ctx.configError}`);
      process.exit(1);
    }
    // Every logged-in command stops here while the halt is in force, before its first request.
    const root = storeDir();
    const answered = ignoresHalt(actionCommand) || answersHaltItself(actionCommand);
    const halt = root && !answered ? readHalt(root) : undefined;
    if (halt) {
      console.error(`${ctx.p(StatusKind.Err)}bird: ${describeHalt(halt)}`);
      process.exit(exitCodeOf(SyncOutcome.Halted));
    }
  });

  registerHelpCommand(program, ctx);
  registerQueryIdsCommand(program, ctx);
  registerPostCommands(program, ctx);
  registerReadCommands(program, ctx);
  registerCapturePageCommand(program, ctx);
  registerSyncCommand(program, ctx);
  registerSearchCommands(program, ctx);
  registerBookmarksCommand(program, ctx);
  registerTweetActionCommands(program, ctx);
  registerFollowCommands(program, ctx);
  registerListsCommand(program, ctx);
  registerHomeCommand(program, ctx);
  registerUserCommands(program, ctx);
  registerUserTweetsCommand(program, ctx);
  registerDmCommands(program, ctx);
  registerNewsCommand(program, ctx);
  registerCheckCommand(program, ctx);

  return program;
}
