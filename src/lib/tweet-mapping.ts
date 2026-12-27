import type { GraphqlTweetResult } from "./graphql-schemas.js";
import { extractMedia } from "./tweet-media.js";
import { extractArticleMetadata, extractTweetText } from "./tweet-text.js";
import type { TweetData } from "./twitter-client-types.js";

export function normalizeQuoteDepth(value?: number): number {
  if (value === undefined || value === null) {
    return 1;
  }
  if (!Number.isFinite(value)) {
    return 1;
  }
  return Math.max(0, Math.floor(value));
}

/** The tweet a result holds, out of the wrapper Twitter puts around one it shows with limited actions. */
export function unwrapTweetResult(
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
    lang: result.legacy?.lang ?? undefined,
    isTranslatable: result.is_translatable ?? undefined,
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
