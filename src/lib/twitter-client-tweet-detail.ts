import { z } from "zod";
import {
  buildTweetDetailPageFeatures,
  buildTweetDetailPageFieldToggles,
  buildTweetDetailPageVariables,
} from "./capture-page-requests.js";
import { DecodeError, decodeResponse, decodeValue } from "./decode.js";
import {
  type GraphqlError,
  GraphqlErrorsEnvelopeSchema,
  GraphqlTweetResultSchema,
  TimelineInstructionSchema,
} from "./graphql-schemas.js";
import { paginateCursor } from "./paginate-cursor.js";
import { sortByCreatedAt } from "./thread-filters.js";
import {
  extractCursorFromInstructions,
  findFocalTweet,
  findTweetInInstructions,
  parseTweetsFromInstructions,
} from "./timeline-instructions.js";
import {
  classifyGraphqlErrors,
  classifyMissingTweet,
  classifyPageFailure,
  ReadFailureKind,
  responseMentionsTweet,
  type TweetReadFailure,
} from "./tweet-read-failure.js";
import { mapTweetResult, unwrapTweetResult } from "./tweet-mapping.js";
import { extractArticleText, firstText } from "./tweet-text.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildArticleFeatures, buildArticleFieldToggles } from "./twitter-client-features.js";
import type { PageResult, RawPageHooks } from "./twitter-client-page-request.js";
import {
  captureGraphqlPage,
  CaptureOperation,
  CaptureOutcome,
  isOkOutcome,
  pageResultWithoutTransport,
} from "./twitter-client-page-request.js";
import type { GetTweetResult, SearchResult, TweetData } from "./twitter-client-types.js";

/** A TweetDetail response: the focal tweet and the conversation timeline, beside any GraphQL errors. */
export const TweetDetailResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      tweetResult: z.object({ result: GraphqlTweetResultSchema.nullish() }).loose().nullish(),
      threaded_conversation_with_injections_v2: z
        .object({ instructions: z.array(TimelineInstructionSchema).nullish() })
        .loose()
        .nullish(),
    })
    .loose()
    .nullish(),
});
type TweetDetailResponse = z.output<typeof TweetDetailResponseSchema>;
type TweetDetailData = NonNullable<TweetDetailResponse["data"]>;

/** A UserArticlesTweets response, read only for the timeline that holds an article's tweet. */
const UserArticlesTweetsResponseSchema = z
  .object({
    data: z
      .object({
        user: z
          .object({
            result: z
              .object({
                timeline: z
                  .object({
                    timeline: z
                      .object({ instructions: z.array(TimelineInstructionSchema).nullish() })
                      .loose()
                      .nullish(),
                  })
                  .loose()
                  .nullish(),
              })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

/**
 * Decodes the parsed body of a TweetDetail page the capture path accepted. A body that fails the
 * schema is the call's error.
 */
function decodeTweetDetailEnvelope(
  envelope: unknown,
): { success: true; envelope: TweetDetailResponse } | { success: false; error: string } {
  try {
    return {
      success: true,
      envelope: decodeValue(envelope, TweetDetailResponseSchema, "TweetDetail"),
    };
  } catch (error) {
    if (error instanceof DecodeError) {
      return { success: false, error: error.message };
    }
    throw error;
  }
}

/** Options for tweet fetching methods */
interface TweetFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
}

/** Options for paginated tweet detail fetch */
interface TweetDetailPaginationOptions extends TweetFetchOptions {
  /** Maximum number of pages to fetch (default: unlimited when using pagination) */
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
  /** Delay in milliseconds between page fetches (default: 1000) */
  pageDelayMs?: number;
}

/** Options for a raw single-page TweetDetail capture. */
interface CaptureTweetDetailPageOptions extends RawPageHooks {
  tweetId: string;
  cursor?: string;
}

export interface TwitterClientTweetDetailMethods {
  getTweet(tweetId: string, options?: TweetFetchOptions): Promise<GetTweetResult>;
  getReplies(tweetId: string, options?: TweetFetchOptions): Promise<SearchResult>;
  getThread(tweetId: string, options?: TweetFetchOptions): Promise<SearchResult>;
  getRepliesPaged(tweetId: string, options?: TweetDetailPaginationOptions): Promise<SearchResult>;
  getThreadPaged(tweetId: string, options?: TweetDetailPaginationOptions): Promise<SearchResult>;
  /** Fetch one raw TweetDetail GraphQL page. Persistence (`onResponse`) runs before JSON parse/retry. */
  captureTweetDetailPage(options: CaptureTweetDetailPageOptions): Promise<PageResult>;
}

export function withTweetDetails<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientTweetDetailMethods> {
  abstract class TwitterClientTweetDetails extends Base {
    private async fetchUserArticlePlainText(
      userId: string,
      tweetId: string,
    ): Promise<{ title?: string; plainText?: string }> {
      const variables = {
        userId,
        count: 20,
        includePromotedContent: true,
        withVoice: true,
        withQuickPromoteEligibilityTweetFields: true,
        withBirdwatchNotes: true,
        withCommunity: true,
        withSafetyModeUserFields: true,
        withSuperFollowsUserFields: true,
        withDownvotePerspective: false,
        withReactionsMetadata: false,
        withReactionsPerspective: false,
        withSuperFollowsTweetFields: true,
        withSuperFollowsReplyCount: false,
        withClientEventToken: false,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(buildArticleFeatures()),
        fieldToggles: JSON.stringify(buildArticleFieldToggles()),
      });

      const queryId = await this.getQueryId("UserArticlesTweets");
      const url = `${TWITTER_API_BASE}/${queryId}/UserArticlesTweets?${params.toString()}`;

      try {
        const response = await this.fetchWithTimeout(url, {
          method: "GET",
          headers: this.getHeaders(),
        });
        if (!response.ok) {
          return {};
        }

        const data = await decodeResponse(
          response,
          UserArticlesTweetsResponseSchema,
          "UserArticlesTweets",
        );
        const result = findTweetInInstructions(
          data.data?.user?.result?.timeline?.timeline?.instructions,
          tweetId,
        );
        if (result) {
          const articleResult = result.article?.article_results?.result;
          const title = firstText(articleResult?.title, result.article?.title);
          const plainText = firstText(articleResult?.plain_text, result.article?.plain_text);
          return { title, plainText };
        }
      } catch {
        return {};
      }

      return {};
    }

    /**
     * Raw single-page TweetDetail capture. Selected-endpoint attempts are gated
     * by `beforeAttempt` (GET, POST fallback, query-ID fallback, and feature repair).
     */
    async captureTweetDetailPage(options: CaptureTweetDetailPageOptions): Promise<PageResult> {
      if (!options.requestId) {
        return pageResultWithoutTransport({
          outcome: CaptureOutcome.Error,
          error: "requestId is required",
          errorKind: "invalid_request",
        });
      }
      if (!options.tweetId) {
        return pageResultWithoutTransport({
          outcome: CaptureOutcome.Error,
          error: "tweetId is required",
          errorKind: "invalid_request",
        });
      }

      return captureGraphqlPage({
        transport: {
          fetchWithTimeout: (url, init) => this.fetchWithTimeout(url, init),
          getHeaders: () => this.getHeaders(),
          refreshQueryIds: () => this.refreshQueryIds(),
        },
        operation: CaptureOperation.TweetDetail,
        requestId: options.requestId,
        getQueryIds: () => this.getTweetDetailQueryIds(),
        buildVariables: () => buildTweetDetailPageVariables(options.tweetId, options.cursor),
        buildFeatures: () => buildTweetDetailPageFeatures(),
        fieldToggles: () => buildTweetDetailPageFieldToggles(),
        allowPostFallback: true,
        featureSetName: "tweetDetail",
        beforeAttempt: options.beforeAttempt,
        onResponse: options.onResponse,
      });
    }

    private async fetchTweetDetail(
      tweetId: string,
      cursor?: string,
    ): Promise<
      | {
          success: true;
          data: TweetDetailData;
          envelope: unknown;
          errors: GraphqlError[];
          status: number;
        }
      | { success: false; error: string; failure: TweetReadFailure }
    > {
      const page = await this.captureTweetDetailPage({
        requestId: `normalized-tweet-detail-${tweetId}`,
        tweetId,
        cursor,
      });
      // An "ok" page always carries the response it was read from.
      if (!isOkOutcome(page.outcome) || page.response === undefined) {
        const failure = classifyPageFailure(page);
        return { success: false, error: failure.message, failure };
      }
      const status = page.response.status;
      if (page.envelope === undefined && status === 200) {
        const error = "Invalid JSON";
        return {
          success: false,
          error,
          failure: { kind: ReadFailureKind.Parse, status, message: error },
        };
      }
      const decoded = decodeTweetDetailEnvelope(page.envelope);
      if (!decoded.success) {
        return {
          ...decoded,
          failure: { kind: ReadFailureKind.Parse, status, message: decoded.error },
        };
      }
      const envelope = decoded.envelope;
      const data = envelope.data ?? {};
      const hasUsableData = Boolean(
        data.tweetResult?.result ||
        data.threaded_conversation_with_injections_v2?.instructions?.length,
      );
      if (envelope.errors && envelope.errors.length > 0 && !hasUsableData) {
        const failure = classifyGraphqlErrors(envelope.errors, status);
        return { success: false, error: failure.message, failure };
      }
      return {
        success: true,
        data,
        envelope: page.envelope,
        errors: envelope.errors ?? [],
        status,
      };
    }

    /**
     * Get tweet details by ID
     */
    async getTweet(tweetId: string, options: TweetFetchOptions = {}): Promise<GetTweetResult> {
      const { includeRaw = false } = options;
      const response = await this.fetchTweetDetail(tweetId);
      if (!response.success) {
        return response;
      }

      const focal = findFocalTweet(
        response.data.threaded_conversation_with_injections_v2?.instructions,
        tweetId,
      );
      // A result carrying the tweet's id wins; one without an id (a tombstone) comes next; a direct
      // result naming another tweet is ignored, as `findFocalTweet` ignores one in a slot.
      const direct = unwrapTweetResult(response.data.tweetResult?.result);
      const tweetResult = [
        direct?.rest_id === tweetId ? direct : undefined,
        focal.result?.rest_id === tweetId ? focal.result : undefined,
        direct && !direct.rest_id ? direct : undefined,
        focal.result,
      ].find((candidate) => candidate !== undefined);

      const mapped = mapTweetResult(tweetResult, { quoteDepth: this.quoteDepth, includeRaw });
      if (mapped) {
        if (tweetResult?.article) {
          const title = firstText(
            tweetResult.article.article_results?.result?.title,
            tweetResult.article.title,
          );
          const articleText = extractArticleText(tweetResult);
          if (title && (!articleText || articleText.trim() === title.trim())) {
            const userId = tweetResult.core?.user_results?.result?.rest_id;
            if (userId) {
              const fallback = await this.fetchUserArticlePlainText(userId, tweetId);
              if (fallback.plainText) {
                mapped.text = fallback.title
                  ? `${fallback.title}\n\n${fallback.plainText}`
                  : fallback.plainText;
              }
            }
          }
        }
        return { success: true, tweet: mapped };
      }
      const failure = classifyMissingTweet({
        result: tweetResult,
        emptySlot: focal.emptySlot,
        mentionedElsewhere:
          tweetResult === undefined && responseMentionsTweet(response.envelope, tweetId),
        errors: response.errors,
        status: response.status,
      });
      return { success: false, error: failure.message, failure };
    }

    /**
     * Get replies to a tweet by ID
     */
    async getReplies(tweetId: string, options: TweetFetchOptions = {}): Promise<SearchResult> {
      const { includeRaw = false } = options;
      const response = await this.fetchTweetDetail(tweetId);
      if (!response.success) {
        return response;
      }

      const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
      const tweets = parseTweetsFromInstructions(instructions, {
        quoteDepth: this.quoteDepth,
        includeRaw,
      });
      const replies = tweets.filter((tweet) => tweet.inReplyToStatusId === tweetId);

      return { success: true, tweets: replies };
    }

    /**
     * Get full conversation thread for a tweet ID
     */
    async getThread(tweetId: string, options: TweetFetchOptions = {}): Promise<SearchResult> {
      const { includeRaw = false } = options;
      const response = await this.fetchTweetDetail(tweetId);
      if (!response.success) {
        return response;
      }

      const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
      const tweets = parseTweetsFromInstructions(instructions, {
        quoteDepth: this.quoteDepth,
        includeRaw,
      });

      const target = tweets.find((t) => t.id === tweetId);
      const rootId = target?.conversationId || tweetId;
      const thread = sortByCreatedAt(tweets.filter((tweet) => tweet.conversationId === rootId));

      return { success: true, tweets: thread };
    }

    /**
     * Get replies to a tweet with pagination support
     */
    async getRepliesPaged(
      tweetId: string,
      options: TweetDetailPaginationOptions = {},
    ): Promise<SearchResult> {
      const { includeRaw = false, maxPages, pageDelayMs = 1000 } = options;

      const result = await paginateCursor<TweetData>({
        cursor: options.cursor,
        maxPages,
        pageDelayMs,
        sleep: async (ms) => this.sleep(ms),
        getKey: (tweet) => tweet.id,
        fetchPage: async (cursor) => {
          const response = await this.fetchTweetDetail(tweetId, cursor);
          if (!response.success) {
            return response;
          }

          const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
          const tweets = parseTweetsFromInstructions(instructions, {
            quoteDepth: this.quoteDepth,
            includeRaw,
          });
          const replies = tweets.filter((tweet) => tweet.inReplyToStatusId === tweetId);
          const pageCursor = extractCursorFromInstructions(instructions);

          return { success: true as const, items: replies, cursor: pageCursor };
        },
      });

      if (result.success) {
        return { success: true, tweets: result.items, nextCursor: result.nextCursor };
      }

      if (result.items) {
        return {
          success: false,
          tweets: result.items,
          nextCursor: result.nextCursor,
          error: result.error,
        };
      }

      return { success: false, error: result.error };
    }

    /**
     * Get full conversation thread with pagination support
     */
    async getThreadPaged(
      tweetId: string,
      options: TweetDetailPaginationOptions = {},
    ): Promise<SearchResult> {
      const { includeRaw = false, maxPages, pageDelayMs = 1000 } = options;
      let rootId: string | undefined;

      const result = await paginateCursor<TweetData>({
        cursor: options.cursor,
        maxPages,
        pageDelayMs,
        sleep: async (ms) => this.sleep(ms),
        getKey: (tweet) => tweet.id,
        fetchPage: async (cursor) => {
          const response = await this.fetchTweetDetail(tweetId, cursor);
          if (!response.success) {
            return response;
          }

          const instructions = response.data.threaded_conversation_with_injections_v2?.instructions;
          const tweets = parseTweetsFromInstructions(instructions, {
            quoteDepth: this.quoteDepth,
            includeRaw,
          });

          if (!rootId) {
            const target = tweets.find((t) => t.id === tweetId);
            rootId = target?.conversationId || tweetId;
          }

          const threadTweets = tweets.filter((tweet) => tweet.conversationId === rootId);
          const pageCursor = extractCursorFromInstructions(instructions);

          return { success: true as const, items: threadTweets, cursor: pageCursor };
        },
      });

      const sortedTweets = sortByCreatedAt(result.items ?? []);

      if (result.success) {
        return { success: true, tweets: sortedTweets, nextCursor: result.nextCursor };
      }

      if (result.items) {
        return {
          success: false,
          tweets: sortedTweets,
          nextCursor: result.nextCursor,
          error: result.error,
        };
      }

      return { success: false, error: result.error };
    }
  }

  return TwitterClientTweetDetails;
}
