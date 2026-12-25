import { uniq } from "es-toolkit";
import { buildArticleFieldToggles, buildTweetDetailFeatures } from "./twitter-client-features.js";

const LIKES_FALLBACK_QUERY_ID = "JR2gceKucIKcVNB_9JkhsA";
const BOOKMARKS_FALLBACK_QUERY_IDS = ["RV1g3b8n_SGOHwkqKYSCFw", "tmd4ifV8RHltzn8ymGg1aw"] as const;

export function buildLikesPageVariables(
  userId: string,
  count: number,
  cursor?: string,
): Record<string, unknown> {
  return {
    userId,
    count,
    includePromotedContent: false,
    withClientEventToken: false,
    withBirdwatchNotes: false,
    withVoice: true,
    ...(cursor ? { cursor } : {}),
  };
}

export function buildBookmarksPageVariables(
  count: number,
  cursor?: string,
): Record<string, unknown> {
  return {
    count,
    includePromotedContent: false,
    withDownvotePerspective: false,
    withReactionsMetadata: false,
    withReactionsPerspective: false,
    ...(cursor ? { cursor } : {}),
  };
}

export function buildTweetDetailPageVariables(
  tweetId: string,
  cursor?: string,
): Record<string, unknown> {
  return {
    focalTweetId: tweetId,
    with_rux_injections: false,
    rankingMode: "Relevance",
    includePromotedContent: true,
    withCommunity: true,
    withQuickPromoteEligibilityTweetFields: true,
    withBirdwatchNotes: true,
    withVoice: true,
    ...(cursor ? { cursor } : {}),
  };
}

export function buildTweetDetailPageFeatures(): Record<string, boolean> {
  return {
    ...buildTweetDetailFeatures(),
    articles_preview_enabled: true,
    articles_rest_api_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    creator_subscriptions_tweet_preview_api_enabled: true,
    graphql_is_translatable_rweb_tweet_is_translatable_enabled: true,
    view_counts_everywhere_api_enabled: true,
    longform_notetweets_consumption_enabled: true,
    responsive_web_twitter_article_tweet_consumption_enabled: true,
    freedom_of_speech_not_reach_fetch_enabled: true,
    standardized_nudges_misinfo: true,
    tweet_with_visibility_results_prefer_gql_limited_actions_policy_enabled: true,
    rweb_video_timestamps_enabled: true,
  };
}

export function buildTweetDetailPageFieldToggles(): Record<string, boolean> {
  return {
    ...buildArticleFieldToggles(),
    withArticleRichContentState: true,
  };
}

export async function resolveLikesQueryIds(
  getQueryId: (name: "Likes") => Promise<string>,
): Promise<string[]> {
  const primary = await getQueryId("Likes");
  return uniq([primary, LIKES_FALLBACK_QUERY_ID]);
}

export async function resolveBookmarksQueryIds(
  getQueryId: (name: "Bookmarks") => Promise<string>,
): Promise<string[]> {
  const primary = await getQueryId("Bookmarks");
  return uniq([primary, ...BOOKMARKS_FALLBACK_QUERY_IDS]);
}
