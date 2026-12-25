import { decodeResponse } from "./decode.js";
import { appendUnique } from "./paginate-cursor.js";
import type { QueryIdAttemptResult } from "./query-id-sequence.js";
import {
  failedWith404,
  finishCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./query-id-sequence.js";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
} from "./timeline-instructions.js";
import { HomeTimelineResponseSchema } from "./timeline-response-schemas.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildHomeTimelineFeatures } from "./twitter-client-features.js";
import type { SearchResult, TweetData } from "./twitter-client-types.js";

const QUERY_UNSPECIFIED_REGEX = /query:\s*unspecified/i;

function isQueryIdMismatch(errors: ReadonlyArray<{ message?: string | null }>): boolean {
  return errors.some((error) => QUERY_UNSPECIFIED_REGEX.test(error.message ?? ""));
}

/** Options for home timeline fetch methods */
interface HomeTimelineFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
}

export interface TwitterClientHomeMethods {
  getHomeTimeline(count?: number, options?: HomeTimelineFetchOptions): Promise<SearchResult>;
  getHomeLatestTimeline(count?: number, options?: HomeTimelineFetchOptions): Promise<SearchResult>;
}

export function withHome<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientHomeMethods> {
  abstract class TwitterClientHome extends Base {
    private async getHomeTimelineQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("HomeTimeline", ["edseUwk9sP5Phz__9TIRnA"]);
    }

    private async getHomeLatestTimelineQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("HomeLatestTimeline", ["iOEZpOdfekFsxSlPQCQtPg"]);
    }

    /**
     * Get the authenticated user's "For You" home timeline
     */
    async getHomeTimeline(
      count = 20,
      options: HomeTimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.fetchHomeTimeline("HomeTimeline", count, options);
    }

    /**
     * Get the authenticated user's "Following" (latest/chronological) home timeline
     */
    async getHomeLatestTimeline(
      count = 20,
      options: HomeTimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.fetchHomeTimeline("HomeLatestTimeline", count, options);
    }

    private async fetchHomeTimeline(
      operation: "HomeTimeline" | "HomeLatestTimeline",
      count: number,
      options: HomeTimelineFetchOptions,
    ): Promise<SearchResult> {
      const { includeRaw = false } = options;
      const features = buildHomeTimelineFeatures();
      const pageSize = 20;
      let tweets: TweetData[] = [];
      let cursor: string | undefined;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const queryIds =
          operation === "HomeTimeline"
            ? await this.getHomeTimelineQueryIds()
            : await this.getHomeLatestTimelineQueryIds();

        const variables = {
          count: pageCount,
          includePromotedContent: true,
          latestControlAvailable: true,
          requestContext: "launch",
          withCommunity: true,
          ...(pageCursor ? { cursor: pageCursor } : {}),
        };

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        const sequence = await tryQueryIdCandidates<
          QueryIdAttemptResult<{ tweets: TweetData[]; cursor: string | undefined }>
        >({
          queryIds,
          send: (queryId) =>
            this.fetchWithTimeout(
              `${TWITTER_API_BASE}/${queryId}/${operation}?${params.toString()}`,
              { method: "GET", headers: this.getHeaders() },
            ),
          handle: async (response, { had404 }) => {
            if (!response.ok) {
              const text = await response.text();
              return finishCandidate({
                success: false,
                error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                had404,
              });
            }

            const data = await decodeResponse(response, HomeTimelineResponseSchema, operation);

            if (data.errors && data.errors.length > 0) {
              const errorMessage = data.errors.map((e) => e.message).join(", ");
              return finishCandidate({
                success: false,
                error: errorMessage,
                had404: had404 || isQueryIdMismatch(data.errors),
              });
            }

            const instructions = data.data?.home?.home_timeline_urt?.instructions ?? undefined;
            const pageTweets = parseTweetsFromInstructions(instructions, {
              quoteDepth: this.quoteDepth,
              includeRaw,
            });
            const nextCursor = extractCursorFromInstructions(instructions);

            return finishCandidate({
              success: true,
              tweets: pageTweets,
              cursor: nextCursor,
              had404,
            });
          },
        });
        return settleQueryIdAttempt(sequence, "Unknown error fetching home timeline");
      };

      while (tweets.length < count) {
        const pageCount = Math.min(pageSize, count - tweets.length);
        const { result: page } = await this.withRefreshedQueryIdsOn404(
          () => fetchPage(pageCount, cursor),
          failedWith404,
        );
        if (!page.success) {
          return { success: false, error: page.error };
        }

        const merged = appendUnique(tweets, page.tweets, (tweet) => tweet.id, count);
        const added = merged.length - tweets.length;
        tweets = merged;

        if (!page.cursor || page.cursor === cursor || page.tweets.length === 0 || added === 0) {
          break;
        }
        cursor = page.cursor;
      }

      return { success: true, tweets };
    }
  }

  return TwitterClientHome;
}
