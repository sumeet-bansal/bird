export type OutputConfig = {
  plain: boolean;
  emoji: boolean;
  color: boolean;
  hyperlinks: boolean;
};

export enum StatusKind {
  Ok = "ok",
  Warn = "warn",
  Err = "err",
  Info = "info",
  Hint = "hint",
}

export enum LabelKind {
  Url = "url",
  Date = "date",
  Bookmarked = "bookmarked",
  Read = "read",
  Source = "source",
  Engine = "engine",
  Credentials = "credentials",
  User = "user",
  UserId = "userId",
  Email = "email",
}

const STATUS: Record<StatusKind, { emoji: string; text: string; plain: string }> = {
  [StatusKind.Ok]: { emoji: "✅", text: "OK:", plain: "[ok]" },
  [StatusKind.Warn]: { emoji: "⚠️", text: "Warning:", plain: "[warn]" },
  [StatusKind.Err]: { emoji: "❌", text: "Error:", plain: "[err]" },
  [StatusKind.Info]: { emoji: "ℹ️", text: "Info:", plain: "[info]" },
  [StatusKind.Hint]: { emoji: "ℹ️", text: "Hint:", plain: "[hint]" },
};

const LABELS: Record<LabelKind, { emoji: string; text: string; plain: string }> = {
  [LabelKind.Url]: { emoji: "🔗", text: "URL:", plain: "url:" },
  [LabelKind.Date]: { emoji: "📅", text: "Date:", plain: "date:" },
  [LabelKind.Bookmarked]: { emoji: "🔖", text: "Bookmarked:", plain: "bookmarked:" },
  [LabelKind.Read]: { emoji: "👁️", text: "Read:", plain: "read:" },
  [LabelKind.Source]: { emoji: "📍", text: "Source:", plain: "source:" },
  [LabelKind.Engine]: { emoji: "⚙️", text: "Engine:", plain: "engine:" },
  [LabelKind.Credentials]: { emoji: "🔑", text: "Credentials:", plain: "credentials:" },
  [LabelKind.User]: { emoji: "🙋", text: "User:", plain: "user:" },
  [LabelKind.UserId]: { emoji: "🪪", text: "User ID:", plain: "user_id:" },
  [LabelKind.Email]: { emoji: "📧", text: "Email:", plain: "email:" },
};

export function resolveOutputConfigFromArgv(
  argv: string[],
  env: NodeJS.ProcessEnv,
  isTty: boolean,
): OutputConfig {
  const hasNoColorEnv = Object.hasOwn(env, "NO_COLOR") || env["TERM"] === "dumb";
  const defaultColor = isTty && !hasNoColorEnv;

  const plain = argv.includes("--plain");
  const emoji = !plain && !argv.includes("--no-emoji");
  const color = !plain && !argv.includes("--no-color") && defaultColor;
  const hyperlinks = !plain && isTty;

  return { plain, emoji, color, hyperlinks };
}

export function resolveOutputConfigFromCommander(
  opts: { plain?: boolean; emoji?: boolean; color?: boolean },
  env: NodeJS.ProcessEnv,
  isTty: boolean,
): OutputConfig {
  const hasNoColorEnv = Object.hasOwn(env, "NO_COLOR") || env["TERM"] === "dumb";
  const defaultColor = isTty && !hasNoColorEnv;

  const plain = Boolean(opts.plain);
  const emoji = !plain && (opts.emoji ?? true);
  const color = !plain && (opts.color ?? true) && defaultColor;
  const hyperlinks = !plain && isTty;

  return { plain, emoji, color, hyperlinks };
}

export function statusPrefix(kind: StatusKind, cfg: OutputConfig): string {
  if (cfg.plain) {
    return `${STATUS[kind].plain} `;
  }
  if (cfg.emoji) {
    return `${STATUS[kind].emoji} `;
  }
  return `${STATUS[kind].text} `;
}

export function labelPrefix(kind: LabelKind, cfg: OutputConfig): string {
  if (cfg.plain) {
    return `${LABELS[kind].plain} `;
  }
  if (cfg.emoji) {
    return `${LABELS[kind].emoji} `;
  }
  return `${LABELS[kind].text} `;
}

export function formatStatsLine(
  stats: { likeCount?: number | null; retweetCount?: number | null; replyCount?: number | null },
  cfg: OutputConfig,
): string {
  const likeCount = stats.likeCount ?? 0;
  const retweetCount = stats.retweetCount ?? 0;
  const replyCount = stats.replyCount ?? 0;

  if (cfg.plain) {
    return `likes: ${likeCount}  retweets: ${retweetCount}  replies: ${replyCount}`;
  }
  if (!cfg.emoji) {
    return `Likes ${likeCount}  Retweets ${retweetCount}  Replies ${replyCount}`;
  }
  return `❤️ ${likeCount}  🔁 ${retweetCount}  💬 ${replyCount}`;
}

function formatTweetUrl(tweetId: string): string {
  return `https://x.com/i/status/${tweetId}`;
}

/**
 * Wraps a URL in OSC 8 escape sequences to make it clickable in supported terminals.
 * Falls back to plain text when not in a TTY or when hyperlinks are disabled.
 */
export function hyperlink(url: string, text?: string, cfg?: OutputConfig): string {
  const displayText = text ?? url;
  // Only use hyperlinks when explicitly enabled (requires TTY and not plain mode)
  if (!cfg?.hyperlinks) {
    return displayText;
  }
  const safeUrl = url.replaceAll("\x1b", "").replaceAll("\x07", "");
  const safeText = displayText.replaceAll("\x1b", "").replaceAll("\x07", "");
  // OSC 8 hyperlink: \x1b]8;;URL\x07TEXT\x1b]8;;\x07
  return `\x1b]8;;${safeUrl}\x07${safeText}\x1b]8;;\x07`;
}

export function formatTweetUrlLine(tweetId: string, cfg: OutputConfig): string {
  const url = formatTweetUrl(tweetId);
  return `${labelPrefix(LabelKind.Url, cfg)}${hyperlink(url, url, cfg)}`;
}
