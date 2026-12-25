import type {
  AbstractConstructor,
  Mixin,
  QueryIdAttemptResult,
  TwitterClientBase,
} from "./twitter-client-base.js";
import {
  finishCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildHomeTimelineFeatures } from "./twitter-client-features.js";
import type { GraphqlTweetResult, SearchResult, TweetData } from "./twitter-client-types.js";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
} from "./twitter-client-utils.js";

const QUERY_UNSPECIFIED_REGEX = /query:\s*unspecified/i;

function isQueryIdMismatch(errors: Array<{ message?: string }>): boolean {
  return errors.some((error) => QUERY_UNSPECIFIED_REGEX.test(error.message ?? ""));
}

/** Options for home timeline fetch methods */
export interface HomeTimelineFetchOptions {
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
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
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

            const data = (await response.json()) as {
              data?: {
                home?: {
                  home_timeline_urt?: {
                    instructions?: Array<{
                      entries?: Array<{
                        content?: {
                          itemContent?: {
                            tweet_results?: {
                              result?: GraphqlTweetResult;
                            };
                          };
                        };
                      }>;
                    }>;
                  };
                };
              };
              errors?: Array<{ message: string }>;
            };

            if (data.errors && data.errors.length > 0) {
              const errorMessage = data.errors.map((e) => e.message).join(", ");
              return finishCandidate({
                success: false,
                error: errorMessage,
                had404: had404 || isQueryIdMismatch(data.errors),
              });
            }

            const instructions = data.data?.home?.home_timeline_urt?.instructions;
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

      const fetchWithRefresh = async (pageCount: number, pageCursor?: string) => {
        const firstAttempt = await fetchPage(pageCount, pageCursor);
        if (firstAttempt.success) {
          return firstAttempt;
        }
        if (firstAttempt.had404) {
          await this.refreshQueryIds();
          const secondAttempt = await fetchPage(pageCount, pageCursor);
          if (secondAttempt.success) {
            return secondAttempt;
          }
          return { success: false as const, error: secondAttempt.error };
        }
        return { success: false as const, error: firstAttempt.error };
      };

      while (tweets.length < count) {
        const pageCount = Math.min(pageSize, count - tweets.length);
        const page = await fetchWithRefresh(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error };
        }

        let added = 0;
        for (const tweet of page.tweets) {
          if (seen.has(tweet.id)) {
            continue;
          }
          seen.add(tweet.id);
          tweets.push(tweet);
          added += 1;
          if (tweets.length >= count) {
            break;
          }
        }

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
