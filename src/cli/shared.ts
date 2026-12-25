import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Command } from "commander";
import JSON5 from "json5";
import kleur from "kleur";
import { z } from "zod";
import { CookieSource, DEFAULT_COOKIE_SOURCES, resolveCredentials } from "../lib/cookies.js";
import { validate } from "../lib/decode.js";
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
import type { TweetData } from "../lib/twitter-client.js";

const CookieSourceSchema = z.enum(CookieSource);

/** A number of milliseconds or a count, which the resolvers also accept as a numeric string. */
const ConfigNumberSchema = z.union([z.number(), z.string()]);

/**
 * `~/.config/bird/config.json5` and `./.birdrc.json5`, per README "Credentials and config". Every
 * field is optional and keys it doesn't name are ignored. Cookie-source names are normalized and
 * checked where credentials resolve, as `--cookie-source` values are.
 */
const BirdConfigSchema = z.object({
  chromeProfile: z.string().optional(),
  chromeProfileDir: z.string().optional(),
  firefoxProfile: z.string().optional(),
  cookieSource: z.union([z.string(), z.array(z.unknown())]).optional(),
  cookieTimeoutMs: ConfigNumberSchema.optional(),
  timeoutMs: ConfigNumberSchema.optional(),
  quoteDepth: ConfigNumberSchema.optional(),
});

export type BirdConfig = z.output<typeof BirdConfigSchema>;

const configFieldSchemas = new Map<string, z.ZodType>(Object.entries(BirdConfigSchema.shape));

/** A JSON5 object, as each config file must hold; its fields are checked once the files merge. */
const JsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * The config the merged files hold. A field of the wrong type costs only itself and is ignored;
 * since files merge first, a local field still masks the global one, whatever its type.
 */
function decodeConfig(merged: Record<string, unknown>): BirdConfig {
  const wellTyped = Object.fromEntries(
    Object.entries(merged).filter(
      ([key, field]) => configFieldSchemas.get(key)?.safeParse(field).success ?? true,
    ),
  );
  const config = validate(BirdConfigSchema, wellTyped);
  return config.success ? config.data : {};
}

export type MediaSpec = { path: string; alt?: string; mime: string; buffer: Buffer };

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

function parseCookieSource(value: string): CookieSource {
  const parsed = CookieSourceSchema.safeParse(value.trim().toLowerCase());
  if (parsed.success) {
    return parsed.data;
  }
  throw new Error(
    `Invalid --cookie-source "${value}". Allowed: ${Object.values(CookieSource).join(", ")}.`,
  );
}

export const collectCookieSource = (
  value: string,
  previous: CookieSource[] = [],
): CookieSource[] => {
  previous.push(parseCookieSource(value));
  return previous;
};

function resolveCookieSourceOrder(input: BirdConfig["cookieSource"]): CookieSource[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input === "string") {
    return [parseCookieSource(input)];
  }
  const sources = input
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => parseCookieSource(entry));
  return sources.length > 0 ? sources : undefined;
}

function resolveTimeoutMs(
  ...values: Array<string | number | undefined | null>
): number | undefined {
  for (const value of values) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

function resolveQuoteDepth(
  ...values: Array<string | number | undefined | null>
): number | undefined {
  for (const value of values) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return undefined;
}

function detectMime(path: string): string | null {
  const ext = path.toLowerCase();
  if (ext.endsWith(".jpg") || ext.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (ext.endsWith(".png")) {
    return "image/png";
  }
  if (ext.endsWith(".webp")) {
    return "image/webp";
  }
  if (ext.endsWith(".gif")) {
    return "image/gif";
  }
  if (ext.endsWith(".mp4") || ext.endsWith(".m4v")) {
    return "video/mp4";
  }
  if (ext.endsWith(".mov")) {
    return "video/quicktime";
  }
  return null;
}

/** A config file's top-level fields; a file whose top level is not an object holds none. */
function readConfigFile(path: string, warn: (message: string) => void): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }
  try {
    const raw = readFileSync(path, "utf8");
    const fields = validate(JsonObjectSchema, JSON5.parse(raw));
    return fields.success ? fields.data : {};
  } catch (error) {
    warn(
      `Failed to parse config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

function loadConfig(home: string, warn: (message: string) => void): BirdConfig {
  const globalPath = join(home, ".config", "bird", "config.json5");
  const localPath = join(process.cwd(), ".birdrc.json5");

  return decodeConfig({
    ...readConfigFile(globalPath, warn),
    ...readConfigFile(localPath, warn),
  });
}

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

  const config = loadConfig(env.HOME || homedir(), (message) => {
    console.error(colors.muted(`${p(StatusKind.Warn)}${message}`));
  });

  function applyOutputFromCommand(command: Command): void {
    const opts = command.optsWithGlobals<{ plain?: boolean; emoji?: boolean; color?: boolean }>();
    output = resolveOutputConfigFromCommander(opts, env, isTty);
    kleur.enabled = output.color;
  }

  function resolveTimeoutFromOptions(options: { timeout?: string | number }): number | undefined {
    return resolveTimeoutMs(options.timeout, config.timeoutMs, env.BIRD_TIMEOUT_MS);
  }

  function resolveCookieTimeoutFromOptions(options: {
    cookieTimeout?: string | number;
  }): number | undefined {
    return resolveTimeoutMs(
      options.cookieTimeout,
      config.cookieTimeoutMs,
      env.BIRD_COOKIE_TIMEOUT_MS,
    );
  }

  function resolveQuoteDepthFromOptions(options: {
    quoteDepth?: string | number;
  }): number | undefined {
    return resolveQuoteDepth(options.quoteDepth, config.quoteDepth, env.BIRD_QUOTE_DEPTH);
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

  function loadMedia(opts: { media: string[]; alts: string[] }): MediaSpec[] {
    if (opts.media.length === 0) {
      return [];
    }
    const specs: MediaSpec[] = [];
    for (const [index, path] of opts.media.entries()) {
      const mime = detectMime(path);
      if (!mime) {
        throw new Error(
          `Unsupported media type for ${path}. Supported: jpg, jpeg, png, webp, gif, mp4, mov`,
        );
      }
      const buffer = readFileSync(path);
      specs.push({ path, mime, buffer, alt: opts.alts[index] });
    }

    const videoCount = specs.filter((m) => m.mime.startsWith("video/")).length;
    if (videoCount > 1) {
      throw new Error("Only one video can be attached");
    }
    if (videoCount === 1 && specs.length > 1) {
      throw new Error("Video cannot be combined with other media");
    }
    if (specs.length > 4) {
      throw new Error("Maximum 4 media attachments");
    }
    return specs;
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
