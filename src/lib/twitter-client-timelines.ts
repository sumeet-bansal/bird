import type {
  AbstractConstructor,
  Mixin,
  QueryIdAttemptResult,
  TwitterClientBase,
} from "./twitter-client-base.js";
import {
  finishCandidate,
  nextCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildBookmarksFeatures, buildLikesFeatures } from "./twitter-client-features.js";
import type { PageResult, RawPageHooks } from "./twitter-client-page-request.js";
import {
  buildBookmarksPageVariables,
  buildLikesPageVariables,
  captureGraphqlPage,
  getLikesInstructions,
  pageResultWithoutTransport,
  resolveBookmarksQueryIds,
  resolveLikesQueryIds,
} from "./twitter-client-page-request.js";
import type { GraphqlTweetResult, SearchResult, TweetData } from "./twitter-client-types.js";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
} from "./twitter-client-utils.js";

/** Options for timeline fetch methods */
export interface TimelineFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
}

/** Options for paged timeline fetch methods */
export interface TimelinePaginationOptions extends TimelineFetchOptions {
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
}

/** Options for a raw single-page Likes capture. */
export interface CaptureLikesPageOptions extends RawPageHooks {
  /** User ID whose likes to fetch. When omitted, library identity discovery runs outside the selected-endpoint gate. */
  userId?: string;
  count?: number;
  cursor?: string;
}

/** Options for a raw single-page Bookmarks capture (the signed-in account's bookmarks). */
export interface CaptureBookmarksPageOptions extends RawPageHooks {
  count?: number;
  cursor?: string;
}

export interface TwitterClientTimelineMethods {
  getBookmarks(count?: number, options?: TimelineFetchOptions): Promise<SearchResult>;
  getAllBookmarks(options?: TimelinePaginationOptions): Promise<SearchResult>;
  getLikes(count?: number, options?: TimelineFetchOptions): Promise<SearchResult>;
  getAllLikes(options?: TimelinePaginationOptions): Promise<SearchResult>;
  /**
   * Fetch one raw Likes GraphQL page. Persistence (`onResponse`) runs before JSON parse/retry.
   * Optional `userId` omission triggers `getCurrentUser` (not a selected Likes attempt).
   */
  captureLikesPage(options: CaptureLikesPageOptions): Promise<PageResult>;
  captureBookmarksPage(options: CaptureBookmarksPageOptions): Promise<PageResult>;
  getBookmarkFolderTimeline(
    folderId: string,
    count?: number,
    options?: TimelineFetchOptions,
  ): Promise<SearchResult>;
  getAllBookmarkFolderTimeline(
    folderId: string,
    options?: TimelinePaginationOptions,
  ): Promise<SearchResult>;
}

export function withTimelines<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientTimelineMethods> {
  abstract class TwitterClientTimelines extends Base {
    private logBookmarksDebug(message: string, data?: Record<string, unknown>): void {
      if (process.env.BIRD_DEBUG_BOOKMARKS !== "1") {
        return;
      }
      if (data) {
        console.error(`[bird][debug][bookmarks] ${message}`, JSON.stringify(data));
      } else {
        console.error(`[bird][debug][bookmarks] ${message}`);
      }
    }

    private async getBookmarksQueryIds(): Promise<string[]> {
      return resolveBookmarksQueryIds((name) => this.getQueryId(name));
    }

    private async getBookmarkFolderQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("BookmarkFolderTimeline", ["KJIQpsvxrTfRIlbaRIySHQ"]);
    }

    private async getLikesQueryIds(): Promise<string[]> {
      return resolveLikesQueryIds((name) => this.getQueryId(name));
    }

    /**
     * Raw single-page Likes capture. Selected-endpoint attempts are gated by
     * `beforeAttempt` (including query fallbacks and feature repairs). Ancillary
     * user-identity discovery is not a selected Likes attempt.
     */
    async captureLikesPage(options: CaptureLikesPageOptions): Promise<PageResult> {
      if (!options.requestId) {
        return pageResultWithoutTransport({
          outcome: "error",
          error: "requestId is required",
          errorKind: "invalid_request",
        });
      }
      const count = options.count ?? 20;
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        return pageResultWithoutTransport({
          outcome: "error",
          error: "count must be an integer from 1 to 20",
          errorKind: "invalid_request",
        });
      }

      let userId = options.userId;
      if (!userId) {
        const userResult = await this.getCurrentUser();
        if (!userResult.success || !userResult.user) {
          return pageResultWithoutTransport({
            outcome: "error",
            error: userResult.error ?? "Could not determine current user",
            errorKind: "user_lookup_failed",
          });
        }
        userId = userResult.user.id;
      }

      return captureGraphqlPage({
        transport: {
          fetchWithTimeout: (url, init) => this.fetchWithTimeout(url, init),
          getHeaders: () => this.getHeaders(),
          refreshQueryIds: () => this.refreshQueryIds(),
        },
        operation: "Likes",
        requestId: options.requestId,
        getQueryIds: () => this.getLikesQueryIds(),
        buildVariables: () => buildLikesPageVariables(userId, count, options.cursor),
        buildFeatures: () => buildLikesFeatures(),
        allowPostFallback: false,
        featureSetName: "likes",
        beforeAttempt: options.beforeAttempt,
        onResponse: options.onResponse,
      });
    }

    /**
     * Raw single-page Bookmarks capture of the signed-in account. Selected-endpoint
     * attempts are gated by `beforeAttempt`, as for Likes; the request is the one
     * `getBookmarks` sends.
     */
    async captureBookmarksPage(options: CaptureBookmarksPageOptions): Promise<PageResult> {
      if (!options.requestId) {
        return pageResultWithoutTransport({
          outcome: "error",
          error: "requestId is required",
          errorKind: "invalid_request",
        });
      }
      const count = options.count ?? 20;
      if (!Number.isInteger(count) || count < 1 || count > 20) {
        return pageResultWithoutTransport({
          outcome: "error",
          error: "count must be an integer from 1 to 20",
          errorKind: "invalid_request",
        });
      }

      return captureGraphqlPage({
        transport: {
          fetchWithTimeout: (url, init) => this.fetchWithTimeout(url, init),
          getHeaders: () => this.getHeaders(),
          refreshQueryIds: () => this.refreshQueryIds(),
        },
        operation: "Bookmarks",
        requestId: options.requestId,
        getQueryIds: () => this.getBookmarksQueryIds(),
        buildVariables: () => buildBookmarksPageVariables(count, options.cursor),
        buildFeatures: () => buildBookmarksFeatures(),
        allowPostFallback: false,
        featureSetName: "bookmarks",
        beforeAttempt: options.beforeAttempt,
        onResponse: options.onResponse,
      });
    }

    /**
     * Get the authenticated user's bookmarks
     */
    async getBookmarks(count = 20, options: TimelineFetchOptions = {}): Promise<SearchResult> {
      return this.getBookmarksPaged(count, options);
    }

    async getAllBookmarks(options?: TimelinePaginationOptions): Promise<SearchResult> {
      return this.getBookmarksPaged(Number.POSITIVE_INFINITY, options);
    }

    /**
     * Get the authenticated user's liked tweets
     */
    async getLikes(count = 20, options: TimelineFetchOptions = {}): Promise<SearchResult> {
      return this.getLikesPaged(count, options);
    }

    async getAllLikes(options?: TimelinePaginationOptions): Promise<SearchResult> {
      return this.getLikesPaged(Number.POSITIVE_INFINITY, options);
    }

    private async getLikesPaged(
      limit: number,
      options: TimelinePaginationOptions = {},
    ): Promise<SearchResult> {
      const userResult = await this.getCurrentUser();
      if (!userResult.success || !userResult.user) {
        return { success: false, error: userResult.error ?? "Could not determine current user" };
      }
      const userId = userResult.user.id;
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const page = await this.captureLikesPage({
          requestId: `normalized-likes-${userId}`,
          userId,
          count: pageCount,
          cursor: pageCursor,
        });
        if (page.outcome !== "ok") {
          const error =
            page.error === "Unknown error fetching page"
              ? "Unknown error fetching likes"
              : page.error;
          return { success: false as const, error: error ?? "Unknown error fetching likes" };
        }
        const instructions = getLikesInstructions(page.envelope);
        const envelope = page.envelope as { errors?: Array<{ message: string }> } | undefined;
        if (envelope?.errors && envelope.errors.length > 0 && !instructions) {
          return {
            success: false as const,
            error: envelope.errors.map((entry) => entry.message).join(", "),
          };
        }
        if (page.envelope === undefined && page.response?.status === 200) {
          return { success: false as const, error: "Invalid JSON" };
        }
        const pageTweets = parseTweetsFromInstructions(
          instructions as Parameters<typeof parseTweetsFromInstructions>[0],
          { quoteDepth: this.quoteDepth, includeRaw },
        );
        const extractedCursor = extractCursorFromInstructions(
          instructions as Parameters<typeof extractCursorFromInstructions>[0],
        );
        return { success: true as const, tweets: pageTweets, cursor: extractedCursor };
      };

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
        const page = await fetchPage(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error };
        }
        pagesFetched += 1;

        let added = 0;
        for (const tweet of page.tweets) {
          if (seen.has(tweet.id)) {
            continue;
          }
          seen.add(tweet.id);
          tweets.push(tweet);
          added += 1;
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    /**
     * Get the authenticated user's bookmark folder timeline
     */
    async getBookmarkFolderTimeline(
      folderId: string,
      count = 20,
      options: TimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.getBookmarkFolderTimelinePaged(folderId, count, options);
    }

    async getAllBookmarkFolderTimeline(
      folderId: string,
      options?: TimelinePaginationOptions,
    ): Promise<SearchResult> {
      return this.getBookmarkFolderTimelinePaged(folderId, Number.POSITIVE_INFINITY, options);
    }

    private async getBookmarksPaged(
      limit: number,
      options: TimelinePaginationOptions = {},
    ): Promise<SearchResult> {
      const features = buildBookmarksFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const queryIds = await this.getBookmarksQueryIds();

        const variables = buildBookmarksPageVariables(pageCount, pageCursor);

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        const sequence = await tryQueryIdCandidates<
          QueryIdAttemptResult<{ tweets: TweetData[]; cursor: string | undefined }>
        >({
          queryIds,
          send: (queryId) => {
            this.logBookmarksDebug("request bookmarks page", {
              queryId,
              pageCount,
              hasCursor: Boolean(pageCursor),
            });
            return this.fetchWithRetry(
              `${TWITTER_API_BASE}/${queryId}/Bookmarks?${params.toString()}`,
              { method: "GET", headers: this.getHeaders() },
            );
          },
          onNotFound: (queryId) => this.logBookmarksDebug("bookmarks 404", { queryId }),
          onError: (queryId, error) =>
            this.logBookmarksDebug("bookmarks request error", { queryId, error }),
          handle: async (response, { queryId, had404 }) => {
            if (!response.ok) {
              const text = await response.text();
              this.logBookmarksDebug("bookmarks non-200", {
                queryId,
                status: response.status,
                body: text.slice(0, 200),
              });
              return finishCandidate({
                success: false,
                error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                had404,
              });
            }

            const data = (await response.json()) as {
              data?: {
                bookmark_timeline_v2?: {
                  timeline?: {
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

            const instructions = data.data?.bookmark_timeline_v2?.timeline?.instructions;
            const pageTweets = parseTweetsFromInstructions(instructions, {
              quoteDepth: this.quoteDepth,
              includeRaw,
            });
            const pageNextCursor = extractCursorFromInstructions(instructions);

            if (data.errors && data.errors.length > 0) {
              this.logBookmarksDebug("bookmarks graphql errors (non-fatal)", {
                queryId,
                errors: data.errors,
              });
              if (!instructions) {
                return nextCandidate(data.errors.map((e) => e.message).join(", "));
              }
            }

            this.logBookmarksDebug("bookmarks page parsed", {
              queryId,
              tweets: pageTweets.length,
              hasNextCursor: Boolean(pageNextCursor),
            });

            return finishCandidate({
              success: true,
              tweets: pageTweets,
              cursor: pageNextCursor,
              had404,
            });
          },
        });
        return settleQueryIdAttempt(sequence, "Unknown error fetching bookmarks");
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

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
        const page = await fetchWithRefresh(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error };
        }
        pagesFetched += 1;

        let added = 0;
        for (const tweet of page.tweets) {
          if (seen.has(tweet.id)) {
            continue;
          }
          seen.add(tweet.id);
          tweets.push(tweet);
          added += 1;
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    private async getBookmarkFolderTimelinePaged(
      folderId: string,
      limit: number,
      options: TimelinePaginationOptions = {},
    ): Promise<SearchResult> {
      const features = buildBookmarksFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const buildVariables = (
        pageCount: number,
        pageCursor: string | undefined,
        includeCount: boolean,
      ) => ({
        bookmark_collection_id: folderId,
        includePromotedContent: true,
        ...(includeCount ? { count: pageCount } : {}),
        ...(pageCursor ? { cursor: pageCursor } : {}),
      });

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const queryIds = await this.getBookmarkFolderQueryIds();

        const tryOnce = async (variables: Record<string, unknown>) => {
          const params = new URLSearchParams({
            variables: JSON.stringify(variables),
            features: JSON.stringify(features),
          });

          const sequence = await tryQueryIdCandidates<
            QueryIdAttemptResult<{ tweets: TweetData[]; cursor: string | undefined }>
          >({
            queryIds,
            send: (queryId) => {
              this.logBookmarksDebug("request bookmark folder page", {
                queryId,
                pageCount,
                hasCursor: Boolean(pageCursor),
                includeCount: Object.hasOwn(variables, "count"),
              });
              return this.fetchWithRetry(
                `${TWITTER_API_BASE}/${queryId}/BookmarkFolderTimeline?${params.toString()}`,
                { method: "GET", headers: this.getHeaders() },
              );
            },
            onNotFound: (queryId) => this.logBookmarksDebug("bookmark folder 404", { queryId }),
            onError: (queryId, error) =>
              this.logBookmarksDebug("bookmark folder request error", { queryId, error }),
            handle: async (response, { queryId, had404 }) => {
              if (!response.ok) {
                const text = await response.text();
                this.logBookmarksDebug("bookmark folder non-200", {
                  queryId,
                  status: response.status,
                  body: text.slice(0, 200),
                });
                return finishCandidate({
                  success: false,
                  error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                  had404,
                });
              }

              const data = (await response.json()) as {
                data?: {
                  bookmark_collection_timeline?: {
                    timeline?: {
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

              const instructions = data.data?.bookmark_collection_timeline?.timeline?.instructions;
              const pageTweets = parseTweetsFromInstructions(instructions, {
                quoteDepth: this.quoteDepth,
                includeRaw,
              });
              const pageNextCursor = extractCursorFromInstructions(instructions);

              if (data.errors && data.errors.length > 0) {
                this.logBookmarksDebug("bookmark folder graphql errors (non-fatal)", {
                  queryId,
                  errors: data.errors,
                });
                if (!instructions) {
                  return nextCandidate(data.errors.map((e) => e.message).join(", "));
                }
              }

              this.logBookmarksDebug("bookmark folder page parsed", {
                queryId,
                tweets: pageTweets.length,
                hasNextCursor: Boolean(pageNextCursor),
              });

              return finishCandidate({
                success: true,
                tweets: pageTweets,
                cursor: pageNextCursor,
                had404,
              });
            },
          });
          return settleQueryIdAttempt(sequence, "Unknown error fetching bookmark folder");
        };

        const withCount = await tryOnce(buildVariables(pageCount, pageCursor, true));
        let attempt = withCount;
        if (!withCount.success && withCount.error.includes('Variable "$count"')) {
          const withoutCount = await tryOnce(buildVariables(pageCount, pageCursor, false));
          // A 404 on the pass with `count` still asks for a query-ID refresh.
          attempt = { ...withoutCount, had404: withCount.had404 || withoutCount.had404 };
        }

        if (!attempt.success && attempt.error.includes('Variable "$cursor"') && pageCursor) {
          return {
            success: false as const,
            error: "Bookmark folder pagination rejected the cursor parameter",
            had404: attempt.had404,
          };
        }

        return attempt;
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

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
        const page = await fetchWithRefresh(pageCount, cursor);
        if (!page.success) {
          return { success: false, error: page.error };
        }
        pagesFetched += 1;

        let added = 0;
        for (const tweet of page.tweets) {
          if (seen.has(tweet.id)) {
            continue;
          }
          seen.add(tweet.id);
          tweets.push(tweet);
          added += 1;
          if (!unlimited && tweets.length >= limit) {
            break;
          }
        }

        const pageCursor = page.cursor;
        if (!pageCursor || pageCursor === cursor || page.tweets.length === 0 || added === 0) {
          nextCursor = undefined;
          break;
        }
        if (maxPages && pagesFetched >= maxPages) {
          nextCursor = pageCursor;
          break;
        }
        cursor = pageCursor;
        nextCursor = pageCursor;
      }

      return { success: true, tweets, nextCursor };
    }

    private async fetchWithRetry(url: string, init: RequestInit): Promise<Response> {
      const maxRetries = 2;
      const baseDelayMs = 500;
      const retryable = new Set([429, 500, 502, 503, 504]);

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const response = await this.fetchWithTimeout(url, init);
        if (!retryable.has(response.status) || attempt === maxRetries) {
          return response;
        }
        this.logBookmarksDebug("retrying bookmarks request", {
          status: response.status,
          attempt,
        });

        // Retry-After supports delta-seconds only; HTTP-date falls back to backoff.
        const retryAfter = response.headers?.get?.("retry-after");
        const retryAfterMs = retryAfter ? Number.parseInt(retryAfter, 10) * 1000 : Number.NaN;
        const backoffMs = Number.isFinite(retryAfterMs)
          ? retryAfterMs
          : baseDelayMs * 2 ** attempt + Math.floor(Math.random() * baseDelayMs);
        await new Promise((resolve) => setTimeout(resolve, backoffMs));
      }

      return this.fetchWithTimeout(url, init);
    }
  }

  return TwitterClientTimelines;
}
