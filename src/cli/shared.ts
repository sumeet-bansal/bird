import { homedir } from "node:os";
import type { Command } from "commander";
import kleur from "kleur";
import { type CookieSource, DEFAULT_COOKIE_SOURCES, resolveCredentials } from "../lib/cookies.js";
import { extractTweetId } from "../lib/extract-tweet-id.js";
import {
  hyperlink,
  LabelKind,
  labelPrefix,
  type OutputConfig,
  resolveOutputConfigFromArgv,
  resolveOutputConfigFromCommander,
  StatusKind,
  statusPrefix,
} from "../lib/output.js";
import { useHaltChecks } from "../lib/halt.js";
import { resolveStoreDir, useStoreDir } from "../lib/store/location.js";
import type { TweetData } from "../lib/twitter-client.js";
import {
  type BirdConfig,
  loadConfig,
  resolveArchiveDir,
  resolveCookieSourceOrder,
  resolveQuoteDepth,
  resolveTimeoutMs,
  timelineIntervals,
} from "./config.js";
import { loadMedia, type MediaSpec } from "./media.js";

export type CliContext = {
  isTty: boolean;
  getOutput: () => OutputConfig;
  colors: {
    banner: (t: string) => string;
    subtitle: (t: string) => string;
    section: (t: string) => string;
    bullet: (t: string) => string;
    command: (t: string) => string;
    option: (t: string) => string;
    argument: (t: string) => string;
    description: (t: string) => string;
    muted: (t: string) => string;
    accent: (t: string) => string;
  };
  p: (kind: StatusKind) => string;
  l: (kind: LabelKind) => string;
  config: BirdConfig;
  /** Where `BIRD_ARCHIVE_DIR` sends this process's responses, when it is set. */
  archiveDir: string | undefined;
  /**
   * Why the config or `BIRD_ARCHIVE_DIR` can't be used. Only a command that needs neither store nor
   * session runs.
   */
  configError: string | undefined;
  applyOutputFromCommand: (command: Command) => void;
  resolveTimeoutFromOptions: (options: { timeout?: string | number }) => number | undefined;
  resolveQuoteDepthFromOptions: (options: { quoteDepth?: string | number }) => number | undefined;
  resolveCredentialsFromOptions: (opts: CredentialsOptions) => ReturnType<CredentialResolver>;
  loadMedia: (opts: { media: string[]; alts: string[] }) => MediaSpec[];
  printTweets: (
    tweets: TweetData[],
    opts?: { json?: boolean; emptyMessage?: string; showSeparator?: boolean },
  ) => void;
  printTweetsResult: (
    result: {
      tweets?: TweetData[];
      nextCursor?: string;
    },
    opts: {
      json: boolean;
      usePagination: boolean;
      emptyMessage: string;
    },
  ) => void;
  extractTweetId: (tweetIdOrUrl: string) => string;
};

type CredentialsOptions = {
  authToken?: string;
  ct0?: string;
  chromeProfile?: string;
  chromeProfileDir?: string;
  firefoxProfile?: string;
  cookieSource?: CookieSource[];
  cookieTimeout?: string | number;
};

export type CredentialResolver = typeof resolveCredentials;

function colorStatus(kind: StatusKind, prefix: string): string {
  switch (kind) {
    case StatusKind.Ok:
      return kleur.green(prefix);
    case StatusKind.Warn:
      return kleur.yellow(prefix);
    case StatusKind.Err:
      return kleur.red(prefix);
    case StatusKind.Info:
      return kleur.cyan(prefix);
    case StatusKind.Hint:
      return kleur.gray(prefix);
  }
}

function colorLabel(kind: LabelKind, prefix: string): string {
  switch (kind) {
    case LabelKind.Url:
    case LabelKind.User:
      return kleur.cyan(prefix);
    case LabelKind.Date:
    case LabelKind.Bookmarked:
    case LabelKind.Read:
    case LabelKind.UserId:
      return kleur.magenta(prefix);
    case LabelKind.Source:
      return kleur.gray(prefix);
    case LabelKind.Engine:
      return kleur.blue(prefix);
    case LabelKind.Credentials:
      return kleur.yellow(prefix);
    case LabelKind.Email:
      return kleur.green(prefix);
  }
}

export function createCliContext(
  normalizedArgs: string[],
  env: NodeJS.ProcessEnv = process.env,
  credentialResolver: CredentialResolver = resolveCredentials,
): CliContext {
  const isTty = process.stdout.isTTY;
  let output: OutputConfig = resolveOutputConfigFromArgv(normalizedArgs, env, isTty);
  kleur.enabled = output.color;

  const wrap =
    (styler: (text: string) => string): ((text: string) => string) =>
    (text: string): string =>
      isTty ? styler(text) : text;

  const colors = {
    banner: wrap((t) => kleur.bold().blue(t)),
    subtitle: wrap((t) => kleur.dim(t)),
    section: wrap((t) => kleur.bold().white(t)),
    bullet: wrap((t) => kleur.blue(t)),
    command: wrap((t) => kleur.bold().cyan(t)),
    option: wrap((t) => kleur.cyan(t)),
    argument: wrap((t) => kleur.magenta(t)),
    description: wrap((t) => kleur.white(t)),
    muted: wrap((t) => kleur.gray(t)),
    accent: wrap((t) => kleur.green(t)),
  };

  const p = (kind: StatusKind): string => {
    const prefix = statusPrefix(kind, output);
    return output.plain || !output.color ? prefix : colorStatus(kind, prefix);
  };

  const l = (kind: LabelKind): string => {
    const prefix = labelPrefix(kind, output);
    return output.plain || !output.color ? prefix : colorLabel(kind, prefix);
  };

  const home = env["HOME"] || homedir();
  const { config, archiveDir, configError } = ((): Pick<
    CliContext,
    "config" | "archiveDir" | "configError"
  > => {
    try {
      return {
        config: loadConfig(home),
        archiveDir: resolveArchiveDir(env["BIRD_ARCHIVE_DIR"], home),
        configError: undefined,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error(colors.muted(`${p(StatusKind.Warn)}${message}`));
      return { config: {}, archiveDir: undefined, configError: message };
    }
  })();
  // A test process has no store unless a test sets one, so it never touches a real one. Nor has a
  // process whose config can't be read, since the file may name another store than the default.
  if (process.env.NODE_ENV !== "test" && configError === undefined) {
    useStoreDir(resolveStoreDir({ configured: config.storeDir, home }), archiveDir);
    useHaltChecks(timelineIntervals(config) !== undefined);
  }

  function applyOutputFromCommand(command: Command): void {
    const opts = command.optsWithGlobals<{ plain?: boolean; emoji?: boolean; color?: boolean }>();
    output = resolveOutputConfigFromCommander(opts, env, isTty);
    kleur.enabled = output.color;
  }

  function resolveTimeoutFromOptions(options: { timeout?: string | number }): number | undefined {
    return resolveTimeoutMs(options.timeout, config.timeoutMs, env["BIRD_TIMEOUT_MS"]);
  }

  function resolveCookieTimeoutFromOptions(options: {
    cookieTimeout?: string | number;
  }): number | undefined {
    return resolveTimeoutMs(
      options.cookieTimeout,
      config.cookieTimeoutMs,
      env["BIRD_COOKIE_TIMEOUT_MS"],
    );
  }

  function resolveQuoteDepthFromOptions(options: {
    quoteDepth?: string | number;
  }): number | undefined {
    return resolveQuoteDepth(options.quoteDepth, config.quoteDepth, env["BIRD_QUOTE_DEPTH"]);
  }

  function resolveCredentialsFromOptions(opts: CredentialsOptions): ReturnType<CredentialResolver> {
    const cookieSource = opts.cookieSource?.length
      ? opts.cookieSource
      : (resolveCookieSourceOrder(config.cookieSource) ?? [...DEFAULT_COOKIE_SOURCES]);
    const chromeProfile =
      opts.chromeProfileDir ||
      opts.chromeProfile ||
      config.chromeProfileDir ||
      config.chromeProfile;
    return credentialResolver({
      authToken: opts.authToken,
      ct0: opts.ct0,
      cookieSource,
      chromeProfile,
      firefoxProfile: opts.firefoxProfile || config.firefoxProfile,
      cookieTimeoutMs: resolveCookieTimeoutFromOptions(opts),
    });
  }

  function printTweets(
    tweets: TweetData[],
    opts: { json?: boolean; emptyMessage?: string; showSeparator?: boolean } = {},
  ) {
    if (opts.json) {
      console.log(JSON.stringify(tweets, null, 2));
      return;
    }
    if (tweets.length === 0) {
      console.log(opts.emptyMessage ?? "No tweets found.");
      return;
    }
    const useEmoji = output.emoji && !output.plain;
    const articleLabel = useEmoji ? "📰" : "Article:";
    const mediaLabel = (type: "photo" | "video" | "animated_gif"): string => {
      if (useEmoji) {
        return type === "video" ? "🎬" : type === "animated_gif" ? "🔄" : "🖼️";
      }
      return type === "video" ? "VIDEO:" : type === "animated_gif" ? "GIF:" : "PHOTO:";
    };
    const quotePrefix = useEmoji
      ? { top: "┌─", mid: "│ ", bot: "└─" }
      : { top: "> ", mid: "> ", bot: "> " };

    for (const tweet of tweets) {
      console.log(`\n@${tweet.author.username} (${tweet.author.name}):`);

      // Display tweet text, with article indicator if present
      if (tweet.article) {
        // Full body mode: text starts with article title (from extractArticleText)
        // Preview mode: text is short tweet intro that doesn't start with title
        const hasFullBody = tweet.text.startsWith(tweet.article.title);
        if (hasFullBody) {
          console.log(`${articleLabel} ${tweet.text}`);
        } else {
          console.log(`${articleLabel} ${tweet.article.title}`);
          if (tweet.article.previewText) {
            console.log(`   ${tweet.article.previewText}`);
          }
        }
      } else {
        console.log(tweet.text);
      }

      // Display media attachments
      if (tweet.media && tweet.media.length > 0) {
        for (const m of tweet.media) {
          console.log(`${mediaLabel(m.type)} ${m.url}`);
        }
      }

      // Display quoted tweet
      if (tweet.quotedTweet) {
        console.log(`${quotePrefix.top} QT @${tweet.quotedTweet.author.username}:`);
        const qtText = tweet.quotedTweet.article
          ? `${articleLabel} ${tweet.quotedTweet.article.title}`
          : tweet.quotedTweet.text;
        // Indent and truncate quoted tweet text
        const maxLen = 280;
        const truncated = qtText.length > maxLen ? `${qtText.slice(0, maxLen)}...` : qtText;
        for (const line of truncated.split("\n").slice(0, 4)) {
          console.log(`${quotePrefix.mid}${line}`);
        }
        // Display quoted tweet media
        if (tweet.quotedTweet.media && tweet.quotedTweet.media.length > 0) {
          for (const m of tweet.quotedTweet.media) {
            console.log(`${quotePrefix.mid}${mediaLabel(m.type)} ${m.url}`);
          }
        }
        console.log(
          `${quotePrefix.bot} https://x.com/${tweet.quotedTweet.author.username}/status/${tweet.quotedTweet.id}`,
        );
      }

      if (tweet.createdAt) {
        console.log(`${l(LabelKind.Date)}${tweet.createdAt}`);
      }
      if (tweet.bookmarkedAt) {
        console.log(`${l(LabelKind.Bookmarked)}${tweet.bookmarkedAt}`);
      }
      if (tweet.readAt) {
        console.log(`${l(LabelKind.Read)}${tweet.readAt}, position ${tweet.position}`);
      }
      const tweetUrl = `https://x.com/${tweet.author.username}/status/${tweet.id}`;
      console.log(`${l(LabelKind.Url)}${hyperlink(tweetUrl, tweetUrl, output)}`);
      if (opts.showSeparator ?? true) {
        console.log("─".repeat(50));
      }
    }
  }

  function printTweetsResult(
    result: { tweets?: TweetData[]; nextCursor?: string },
    opts: { json: boolean; usePagination: boolean; emptyMessage: string },
  ) {
    const tweets = result.tweets ?? [];
    if (opts.json && opts.usePagination) {
      console.log(JSON.stringify({ tweets, nextCursor: result.nextCursor ?? null }, null, 2));
      return;
    }
    printTweets(tweets, { json: opts.json, emptyMessage: opts.emptyMessage });
  }

  return {
    isTty,
    getOutput: () => output,
    colors,
    p,
    l,
    config,
    archiveDir,
    configError,
    applyOutputFromCommand,
    resolveTimeoutFromOptions,
    resolveQuoteDepthFromOptions,
    resolveCredentialsFromOptions,
    loadMedia,
    printTweets,
    printTweetsResult,
    extractTweetId,
  };
}
