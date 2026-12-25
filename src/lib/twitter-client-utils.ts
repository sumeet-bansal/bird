import { uniq, uniqBy } from "es-toolkit";
import { summarizeIssues, validate } from "./decode.js";
import {
  type ContentBlock,
  type ContentState,
  type ContentStateEntityValue,
  type GraphqlMediaEntity,
  type GraphqlTweetResult,
  type TimelineEntry,
  type TimelineInstruction,
  TimelineEntrySchema,
} from "./graphql-schemas.js";
import type { TweetData, TweetMedia, TwitterUser } from "./twitter-client-types.js";

export function normalizeQuoteDepth(value?: number): number {
  if (value === undefined || value === null) {
    return 1;
  }
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.max(0, Math.floor(value));
}

export function firstText(...values: Array<string | undefined | null>): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return undefined;
}

/** The article fields whose string values `collectTextFields` gathers. */
const ARTICLE_TEXT_KEYS: ReadonlySet<string> = new Set(["text", "title"]);

function collectTextFields(value: unknown, keys: ReadonlySet<string>): string[] {
  if (!value || typeof value === "string") {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectTextFields(item, keys));
  }

  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => {
      if (keys.has(key) && typeof nested === "string") {
        const trimmed = nested.trim();
        return trimmed ? [trimmed] : [];
      }
      return collectTextFields(nested, keys);
    });
  }

  return [];
}

// ============================================================================
// Draft.js Content State Parser for Long-form Tweets (X Articles)
// ============================================================================

/**
 * Renders a Draft.js content_state into readable markdown/text format.
 * Handles blocks (paragraphs, headers, lists) and entities (code blocks, links, tweets, dividers).
 */
export function renderContentState(
  contentState: ContentState | null | undefined,
): string | undefined {
  if (!contentState?.blocks || contentState.blocks.length === 0) {
    return undefined;
  }

  // Build entity lookup map from array/object formats
  const rawEntityMap = contentState.entityMap ?? [];
  const entityMap = new Map<number, ContentStateEntityValue>(
    Array.isArray(rawEntityMap)
      ? rawEntityMap.flatMap((entry): Array<[number, ContentStateEntityValue]> => {
          const key = Number.parseInt(entry.key ?? "", 10);
          return !Number.isNaN(key) && entry.value ? [[key, entry.value]] : [];
        })
      : Object.entries(rawEntityMap).flatMap(
          ([key, value]): Array<[number, ContentStateEntityValue]> => {
            const keyNumber = Number.parseInt(key, 10);
            return Number.isNaN(keyNumber) ? [] : [[keyNumber, value]];
          },
        ),
  );

  // An ordered-list item's number is its position in the current run of consecutive
  // ordered-list items; any other block ends the run.
  let orderedListCounter = 0;
  const outputLines = contentState.blocks.flatMap((block) => {
    orderedListCounter = block.type === "ordered-list-item" ? orderedListCounter + 1 : 0;
    const line = renderBlockLine(block, entityMap, orderedListCounter);
    return line ? [line] : [];
  });

  const result = outputLines.join("\n\n");
  return result.trim() || undefined;
}

/** One block's output line, or undefined when it renders nothing. */
function renderBlockLine(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
  orderedListNumber: number,
): string | undefined {
  switch (block.type) {
    case "unstyled":
      // Plain paragraph - just output text with any inline formatting
      return renderBlockText(block, entityMap) || undefined;
    case "header-one":
      return prefixed("# ", renderBlockText(block, entityMap));
    case "header-two":
      return prefixed("## ", renderBlockText(block, entityMap));
    case "header-three":
      return prefixed("### ", renderBlockText(block, entityMap));
    case "unordered-list-item":
      return prefixed("- ", renderBlockText(block, entityMap));
    case "ordered-list-item":
      return prefixed(`${orderedListNumber}. `, renderBlockText(block, entityMap));
    case "blockquote":
      return prefixed("> ", renderBlockText(block, entityMap));
    case "atomic":
      // Atomic blocks are placeholders for embedded entities
      return renderAtomicBlock(block, entityMap) || undefined;
    case null:
    case undefined:
    default:
      // Fallback: just output the text
      return renderBlockText(block, entityMap) || undefined;
  }
}

function prefixed(prefix: string, text: string): string | undefined {
  return text ? `${prefix}${text}` : undefined;
}

function entityAt(
  entityMap: Map<number, ContentStateEntityValue>,
  key: number | null | undefined,
): ContentStateEntityValue | undefined {
  return typeof key === "number" ? entityMap.get(key) : undefined;
}

/**
 * Renders text content of a block, applying inline link entities.
 */
function renderBlockText(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
): string {
  // Handle LINK entities by appending URL in markdown format
  // Process in reverse order to not mess up offsets
  const linkRanges = (block.entityRanges ?? [])
    .filter((range) => {
      const entity = entityAt(entityMap, range.key);
      return entity?.type === "LINK" && entity.data?.url;
    })
    .toSorted((a, b) => (b.offset ?? 0) - (a.offset ?? 0));

  const text = linkRanges.reduce((current, range) => {
    const entity = entityAt(entityMap, range.key);
    if (entity?.data?.url && typeof range.offset === "number" && typeof range.length === "number") {
      const linkText = current.slice(range.offset, range.offset + range.length);
      const markdownLink = `[${linkText}](${entity.data.url})`;
      return (
        current.slice(0, range.offset) + markdownLink + current.slice(range.offset + range.length)
      );
    }
    return current;
  }, block.text ?? "");

  return text.trim();
}

/**
 * Renders an atomic block by looking up its entity and returning appropriate content.
 */
function renderAtomicBlock(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
): string | undefined {
  const entityRanges = block.entityRanges ?? [];
  if (entityRanges.length === 0) {
    return undefined;
  }

  const entity = entityAt(entityMap, entityRanges[0].key);

  if (!entity) {
    return undefined;
  }

  switch (entity.type) {
    case "MARKDOWN":
      // Code blocks and other markdown content - output as-is
      return entity.data?.markdown?.trim();

    case "DIVIDER":
      return "---";

    case "TWEET":
      if (entity.data?.tweetId) {
        return `[Embedded Tweet: https://x.com/i/status/${entity.data.tweetId}]`;
      }
      return undefined;

    case "LINK":
      if (entity.data?.url) {
        return `[Link: ${entity.data.url}]`;
      }
      return undefined;

    case "IMAGE":
      // Images in atomic blocks - could extract URL if available
      return "[Image]";

    case null:
    case undefined:
    default:
      return undefined;
  }
}

export function extractArticleText(result: GraphqlTweetResult | undefined): string | undefined {
  const article = result?.article;
  if (!article) {
    return undefined;
  }

  const articleResult = article.article_results?.result ?? article;
  if (process.env.BIRD_DEBUG_ARTICLE === "1") {
    console.error(
      "[bird][debug][article] payload:",
      JSON.stringify(
        {
          rest_id: result?.rest_id,
          article: articleResult,
          note_tweet: result?.note_tweet?.note_tweet_results?.result ?? null,
        },
        null,
        2,
      ),
    );
  }

  const title = firstText(articleResult.title, article.title);

  // Try to render from rich content_state first (Draft.js format with blocks + entityMap)
  // This preserves code blocks, embedded tweets, markdown, etc.
  const contentState = article.article_results?.result?.content_state;
  const richBody = renderContentState(contentState);
  if (richBody) {
    // Rich content found - prepend title if not already included
    if (title) {
      const normalizedTitle = title.trim();
      const trimmedBody = richBody.trimStart();
      const headingMatches = [
        `# ${normalizedTitle}`,
        `## ${normalizedTitle}`,
        `### ${normalizedTitle}`,
      ];
      const hasTitle =
        trimmedBody === normalizedTitle ||
        trimmedBody.startsWith(`${normalizedTitle}\n`) ||
        headingMatches.some((heading) => trimmedBody.startsWith(heading));
      if (!hasTitle) {
        return `${title}\n\n${richBody}`;
      }
    }
    return richBody;
  }

  // Fallback to plain text extraction for articles without rich content_state
  const plainBody = firstText(
    articleResult.plain_text,
    article.plain_text,
    articleResult.body?.text,
    articleResult.body?.richtext?.text,
    articleResult.body?.rich_text?.text,
    articleResult.content?.text,
    articleResult.content?.richtext?.text,
    articleResult.content?.rich_text?.text,
    articleResult.text,
    articleResult.richtext?.text,
    articleResult.rich_text?.text,
    article.body?.text,
    article.body?.richtext?.text,
    article.body?.rich_text?.text,
    article.content?.text,
    article.content?.richtext?.text,
    article.content?.rich_text?.text,
    article.text,
    article.richtext?.text,
    article.rich_text?.text,
  );

  const distinctBody =
    plainBody && title && plainBody.trim() === title.trim() ? undefined : plainBody;
  const body = distinctBody ?? collectedArticleBody(articleResult, article, title);

  if (title && body && !body.startsWith(title)) {
    return `${title}\n\n${body}`;
  }

  return body ?? title;
}

/** The article's text and title fields joined, minus the title, for articles with no body field. */
function collectedArticleBody(
  articleResult: unknown,
  article: unknown,
  title: string | undefined,
): string | undefined {
  const unique = uniq([
    ...collectTextFields(articleResult, ARTICLE_TEXT_KEYS),
    ...collectTextFields(article, ARTICLE_TEXT_KEYS),
  ]);
  const filtered = title ? unique.filter((value) => value !== title) : unique;
  return filtered.length > 0 ? filtered.join("\n\n") : undefined;
}

function extractNoteTweetText(result: GraphqlTweetResult | undefined): string | undefined {
  const note = result?.note_tweet?.note_tweet_results?.result;
  if (!note) {
    return undefined;
  }

  return firstText(
    note.text,
    note.richtext?.text,
    note.rich_text?.text,
    note.content?.text,
    note.content?.richtext?.text,
    note.content?.rich_text?.text,
  );
}

function extractTweetText(result: GraphqlTweetResult | undefined): string | undefined {
  return (
    extractArticleText(result) ??
    extractNoteTweetText(result) ??
    firstText(result?.legacy?.full_text)
  );
}

export function extractArticleMetadata(
  result: GraphqlTweetResult | undefined,
): { title: string; previewText?: string } | undefined {
  const article = result?.article;
  if (!article) {
    return undefined;
  }

  const articleResult = article.article_results?.result ?? article;
  const title = firstText(articleResult.title, article.title);
  if (!title) {
    return undefined;
  }

  // preview_text is available in home timeline responses
  const previewText = firstText(articleResult.preview_text, article.preview_text);

  return { title, previewText };
}

export function extractMedia(result: GraphqlTweetResult | undefined): TweetMedia[] | undefined {
  // Prefer extended_entities (has video info), fall back to entities
  const rawMedia = result?.legacy?.extended_entities?.media ?? result?.legacy?.entities?.media;
  if (!rawMedia || rawMedia.length === 0) {
    return undefined;
  }

  const media = rawMedia.flatMap((item): TweetMedia[] => {
    if (!item.type || !item.media_url_https) {
      return [];
    }

    // Get dimensions from largest available size
    const sizes = item.sizes;
    const dimensions = sizes?.large ?? sizes?.medium;

    return [
      {
        type: item.type,
        url: item.media_url_https,
        ...(dimensions
          ? { width: dimensions.w ?? undefined, height: dimensions.h ?? undefined }
          : {}),
        // For thumbnails/previews
        ...(sizes?.small ? { previewUrl: `${item.media_url_https}:small` } : {}),
        ...videoFields(item),
      },
    ];
  });

  return media.length > 0 ? media : undefined;
}

/** The video URL and duration of a video or animated GIF; empty for any other media. */
function videoFields(item: GraphqlMediaEntity): Pick<TweetMedia, "videoUrl" | "durationMs"> {
  if ((item.type !== "video" && item.type !== "animated_gif") || !item.video_info?.variants) {
    return {};
  }
  // Prefer highest bitrate MP4, fall back to first MP4 when bitrate is missing.
  const mp4Variants = item.video_info.variants.filter(
    (v): v is { bitrate?: number; content_type: string; url: string } =>
      v.content_type === "video/mp4" && typeof v.url === "string",
  );
  const mp4WithBitrate = mp4Variants
    .filter(
      (v): v is { bitrate: number; content_type: string; url: string } =>
        typeof v.bitrate === "number",
    )
    .toSorted((a, b) => b.bitrate - a.bitrate);
  const selectedVariant = mp4WithBitrate[0] ?? mp4Variants[0];

  return {
    ...(selectedVariant ? { videoUrl: selectedVariant.url } : {}),
    ...(typeof item.video_info.duration_millis === "number"
      ? { durationMs: item.video_info.duration_millis }
      : {}),
  };
}

function unwrapTweetResult(
  result: GraphqlTweetResult | null | undefined,
): GraphqlTweetResult | undefined {
  if (!result) {
    return undefined;
  }
  if (result.tweet) {
    return result.tweet;
  }
  return result;
}

export interface MapTweetResultOptions {
  quoteDepth: number;
  includeRaw?: boolean;
}

export function mapTweetResult(
  result: GraphqlTweetResult | undefined,
  quoteDepthOrOptions: number | MapTweetResultOptions,
): TweetData | undefined {
  const options: MapTweetResultOptions =
    typeof quoteDepthOrOptions === "number"
      ? { quoteDepth: quoteDepthOrOptions }
      : quoteDepthOrOptions;
  const { quoteDepth, includeRaw = false } = options;

  const userResult = result?.core?.user_results?.result;
  const userLegacy = userResult?.legacy;
  const userCore = userResult?.core;
  const username = userLegacy?.screen_name ?? userCore?.screen_name;
  const name = userLegacy?.name ?? userCore?.name ?? username;
  const userId = userResult?.rest_id;
  if (!result?.rest_id || !username) {
    return undefined;
  }

  const text = extractTweetText(result);
  if (!text) {
    return undefined;
  }

  const quotedResult =
    quoteDepth > 0 ? unwrapTweetResult(result.quoted_status_result?.result) : undefined;
  const quotedTweet = quotedResult
    ? mapTweetResult(quotedResult, { quoteDepth: quoteDepth - 1, includeRaw })
    : undefined;

  const media = extractMedia(result);
  const article = extractArticleMetadata(result);

  return {
    id: result.rest_id,
    text,
    createdAt: result.legacy?.created_at ?? undefined,
    replyCount: result.legacy?.reply_count ?? undefined,
    retweetCount: result.legacy?.retweet_count ?? undefined,
    likeCount: result.legacy?.favorite_count ?? undefined,
    conversationId: result.legacy?.conversation_id_str ?? undefined,
    inReplyToStatusId: result.legacy?.in_reply_to_status_id_str ?? undefined,
    author: {
      username,
      name: name || username,
    },
    authorId: userId ?? undefined,
    quotedTweet,
    media,
    article,
    ...(includeRaw ? { _raw: result } : {}),
  };
}

/**
 * Each instruction's decoded entries, keyed by its `entries` array, so a page is decoded (and
 * warned about) once however many parsers read it.
 */
const decodedEntriesByList = new WeakMap<unknown[], TimelineEntry[]>();

/**
 * Decodes an instruction's entries one by one. A malformed entry costs only itself: it is
 * skipped with one stderr warning that names its issue paths, never its values.
 */
function decodeEntries(entries: unknown[]): TimelineEntry[] {
  const cached = decodedEntriesByList.get(entries);
  if (cached) {
    return cached;
  }
  const decoded = entries.flatMap((entry) => {
    const result = validate(TimelineEntrySchema, entry);
    if (result.success) {
      return [result.data];
    }
    console.error(`bird: skipped a malformed timeline entry (${summarizeIssues(result.error)})`);
    return [];
  });
  decodedEntriesByList.set(entries, decoded);
  return decoded;
}

/** Every well-formed entry in each instruction's `entries`, in order; the singular `entry` is not read. */
function decodedEntriesOf(instructions: TimelineInstruction[] | null | undefined): TimelineEntry[] {
  return (instructions ?? []).flatMap((instruction) => decodeEntries(instruction.entries ?? []));
}

export function findTweetInInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  tweetId: string,
): GraphqlTweetResult | undefined {
  for (const entry of decodedEntriesOf(instructions)) {
    const result = entry.content?.itemContent?.tweet_results?.result;
    if (result?.rest_id === tweetId) {
      return result;
    }
  }
  return undefined;
}

function collectTweetResultsFromEntry(entry: TimelineEntry): GraphqlTweetResult[] {
  const content = entry.content;
  return [
    content?.itemContent?.tweet_results?.result,
    content?.item?.itemContent?.tweet_results?.result,
    ...(content?.items ?? []).flatMap((item) => [
      item.item?.itemContent?.tweet_results?.result,
      item.itemContent?.tweet_results?.result,
      item.content?.itemContent?.tweet_results?.result,
    ]),
  ].filter((result): result is GraphqlTweetResult => Boolean(result?.rest_id));
}

export interface ParseTweetsOptions {
  quoteDepth: number;
  includeRaw?: boolean;
}

export function parseTweetsFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  quoteDepthOrOptions: number | ParseTweetsOptions,
): TweetData[] {
  const options: ParseTweetsOptions =
    typeof quoteDepthOrOptions === "number"
      ? { quoteDepth: quoteDepthOrOptions }
      : quoteDepthOrOptions;
  const { quoteDepth, includeRaw = false } = options;

  const tweets = decodedEntriesOf(instructions)
    // Paid ads; nothing downstream can tell them from organic tweets once parsed.
    .filter((entry) => !entry.entryId?.startsWith("promoted-"))
    .flatMap((entry) => collectTweetResultsFromEntry(entry))
    .flatMap((result) => {
      const mapped = mapTweetResult(result, { quoteDepth, includeRaw });
      return mapped ? [mapped] : [];
    });
  return uniqBy(tweets, (tweet) => tweet.id);
}

export function extractCursorFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  cursorType = "Bottom",
): string | undefined {
  for (const entry of decodedEntriesOf(instructions)) {
    const content = entry.content;
    if (content?.cursorType === cursorType && content.value) {
      return content.value;
    }
  }
  return undefined;
}

export function parseUsersFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
): TwitterUser[] {
  return decodedEntriesOf(instructions).flatMap((entry): TwitterUser[] => {
    const rawUserResult = entry.content?.itemContent?.user_results?.result;
    const userResult =
      rawUserResult?.__typename === "UserWithVisibilityResults" && rawUserResult.user
        ? rawUserResult.user
        : rawUserResult;

    if (!userResult || userResult.__typename !== "User") {
      return [];
    }

    const legacy = userResult.legacy;
    const core = userResult.core;
    const username = legacy?.screen_name ?? core?.screen_name;
    if (!userResult.rest_id || !username) {
      return [];
    }

    return [
      {
        id: userResult.rest_id,
        username,
        name: legacy?.name ?? core?.name ?? username,
        description: legacy?.description ?? undefined,
        followersCount: legacy?.followers_count ?? undefined,
        followingCount: legacy?.friends_count ?? undefined,
        isBlueVerified: userResult.is_blue_verified ?? undefined,
        profileImageUrl:
          legacy?.profile_image_url_https ?? userResult.avatar?.image_url ?? undefined,
        createdAt: legacy?.created_at ?? core?.created_at ?? undefined,
      },
    ];
  });
}
