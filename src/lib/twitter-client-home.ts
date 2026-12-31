import { decodeResponse } from "./decode.js";
import { homeOperation, HomePage } from "./home-page.js";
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

/** A known good query ID for each page, tried after the current one. */
const FALLBACK_QUERY_IDS: Record<HomePage, string> = {
  [HomePage.ForYou]: "edseUwk9sP5Phz__9TIRnA",
  [HomePage.Following]: "iOEZpOdfekFsxSlPQCQtPg",
};
/** The tweets asked for in one request, at most. */
const PAGE_SIZE = 20;

const QUERY_UNSPECIFIED_REGEX = /query:\s*unspecified/i;

function isQueryIdMismatch(errors: ReadonlyArray<{ message?: string | null }>): boolean {
  return errors.some((error) => QUERY_UNSPECIFIED_REGEX.test(error.message ?? ""));
}

/** Options for home timeline fetch methods */
interface HomeTimelineFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
}

type HomePageTweets = { tweets: TweetData[]; cursor: string | undefined };
type HomePageResult = ({ success: true } & HomePageTweets) | { success: false; error: string };

export interface TwitterClientHomeMethods {
  getHomeTimeline(count?: number, options?: HomeTimelineFetchOptions): Promise<SearchResult>;
  getHomeLatestTimeline(count?: number, options?: HomeTimelineFetchOptions): Promise<SearchResult>;
  getHomePage(page: HomePage, cursor?: string): Promise<HomePageResult>;
}

export function withHome<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientHomeMethods> {
  abstract class TwitterClientHome extends Base {
    private async getHomeQueryIds(page: HomePage): Promise<string[]> {
      return this.getQueryIdCandidates(homeOperation(page), [FALLBACK_QUERY_IDS[page]]);
    }

    /**
     * Get the authenticated user's "For You" home timeline
     */
    async getHomeTimeline(
      count = 20,
      options: HomeTimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.fetchHomeTimeline(HomePage.ForYou, count, options);
    }

    /**
     * Get the authenticated user's "Following" (latest/chronological) home timeline
     */
    async getHomeLatestTimeline(
      count = 20,
      options: HomeTimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.fetchHomeTimeline(HomePage.Following, count, options);
    }

    /** Requests one whole page of `page`, from its top or from `cursor`. */
    async getHomePage(page: HomePage, cursor?: string): Promise<HomePageResult> {
      return this.fetchHomePage(page, { count: PAGE_SIZE, cursor, includeRaw: false });
    }

    private async fetchHomePage(
      page: HomePage,
      request: { count: number; cursor: string | undefined; includeRaw: boolean },
    ): Promise<HomePageResult> {
      const operation = homeOperation(page);
      const features = buildHomeTimelineFeatures();

      const attempt = async () => {
        const queryIds = await this.getHomeQueryIds(page);

        const variables = {
          count: request.count,
          includePromotedContent: true,
          latestControlAvailable: true,
          requestContext: "launch",
          withCommunity: true,
          ...(request.cursor ? { cursor: request.cursor } : {}),
        };

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        const sequence = await tryQueryIdCandidates<QueryIdAttemptResult<HomePageTweets>>({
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
              includeRaw: request.includeRaw,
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

      const { result } = await this.withRefreshedQueryIdsOn404(attempt, failedWith404);
      return result;
    }

    private async fetchHomeTimeline(
      page: HomePage,
      count: number,
      options: HomeTimelineFetchOptions,
    ): Promise<SearchResult> {
      const { includeRaw = false } = options;
      let tweets: TweetData[] = [];
      let cursor: string | undefined;

      while (tweets.length < count) {
        const result = await this.fetchHomePage(page, {
          count: Math.min(PAGE_SIZE, count - tweets.length),
          cursor,
          includeRaw,
        });
        if (!result.success) {
          return { success: false, error: result.error };
        }

        const merged = appendUnique(tweets, result.tweets, (tweet) => tweet.id, count);
        const added = merged.length - tweets.length;
        tweets = merged;

        if (
          !result.cursor ||
          result.cursor === cursor ||
          result.tweets.length === 0 ||
          added === 0
        ) {
          break;
        }
        cursor = result.cursor;
      }

      return { success: true, tweets };
    }
  }

  return TwitterClientHome;
}
