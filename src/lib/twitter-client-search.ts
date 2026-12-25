import { z } from "zod";
import { decodeResponse, decodeText, validate } from "./decode.js";
import { GraphqlErrorsEnvelopeSchema, TimelineInstructionSchema } from "./graphql-schemas.js";
import type {
  AbstractConstructor,
  Mixin,
  QueryIdAttemptResult,
  TwitterClientBase,
} from "./twitter-client-base.js";
import {
  failedWith404,
  finishCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildSearchFeatures } from "./twitter-client-features.js";
import type { SearchResult, TweetData } from "./twitter-client-types.js";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
} from "./twitter-client-utils.js";

const RAW_QUERY_MISSING_REGEX = /must be defined/i;

/** A SearchTimeline response: the timeline instructions bird reads, beside any GraphQL errors. */
export const SearchTimelineResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      search_by_raw_query: z
        .object({
          search_timeline: z
            .object({
              timeline: z
                .object({ instructions: z.array(TimelineInstructionSchema).optional() })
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
});

/**
 * The body of a rejected SearchTimeline request, read only to spot a stale query ID. Its errors
 * stay unknown so each is checked on its own for either signal: a malformed error, or a malformed
 * field beside one signal, never hides the other.
 */
const SearchTimelineErrorBodySchema = z.object({ errors: z.array(z.unknown()).optional() }).loose();

/** An error whose extension code says the query ID does not match the operation. */
const ValidationFailedErrorSchema = z
  .object({
    extensions: z.object({ code: z.literal("GRAPHQL_VALIDATION_FAILED") }).loose(),
  })
  .loose();

/** An error that names its path (an array, or a string read the same way) and message. */
const PathMessageErrorSchema = z
  .object({
    message: z.string(),
    path: z.union([z.array(z.union([z.string(), z.number()])), z.string()]),
  })
  .loose();

function signalsQueryIdMismatch(error: unknown): boolean {
  if (validate(ValidationFailedErrorSchema, error).success) {
    return true;
  }
  const located = validate(PathMessageErrorSchema, error);
  return (
    located.success &&
    located.data.path.includes("rawQuery") &&
    RAW_QUERY_MISSING_REGEX.test(located.data.message)
  );
}

/** Options for search methods */
export interface SearchFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
}

/** Options for paged search methods */
export interface SearchPaginationOptions extends SearchFetchOptions {
  maxPages?: number;
  /** Starting cursor for pagination (resume from previous fetch) */
  cursor?: string;
}

export interface TwitterClientSearchMethods {
  search(query: string, count?: number, options?: SearchFetchOptions): Promise<SearchResult>;
  getAllSearchResults(query: string, options?: SearchPaginationOptions): Promise<SearchResult>;
}

function isQueryIdMismatch(payload: string): boolean {
  try {
    const parsed = decodeText(payload, SearchTimelineErrorBodySchema, "SearchTimeline");
    return parsed.errors?.some(signalsQueryIdMismatch) ?? false;
  } catch {
    return false;
  }
}

export function withSearch<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientSearchMethods> {
  abstract class TwitterClientSearch extends Base {
    /**
     * Search for tweets matching a query
     */
    async search(
      query: string,
      count = 20,
      options: SearchFetchOptions = {},
    ): Promise<SearchResult> {
      return this.searchPaged(query, count, options);
    }

    /**
     * Get all search results (paged)
     */
    async getAllSearchResults(
      query: string,
      options?: SearchPaginationOptions,
    ): Promise<SearchResult> {
      return this.searchPaged(query, Number.POSITIVE_INFINITY, options);
    }

    private async searchPaged(
      query: string,
      limit: number,
      options: SearchPaginationOptions = {},
    ): Promise<SearchResult> {
      const features = buildSearchFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const queryIds = await this.getSearchTimelineQueryIds();

        const variables = {
          rawQuery: query,
          count: pageCount,
          querySource: "typed_query",
          product: "Latest",
          ...(pageCursor ? { cursor: pageCursor } : {}),
        };

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
        });

        const sequence = await tryQueryIdCandidates<
          QueryIdAttemptResult<{ tweets: TweetData[]; cursor: string | undefined }>
        >({
          queryIds,
          send: (queryId) =>
            this.fetchWithTimeout(
              `${TWITTER_API_BASE}/${queryId}/SearchTimeline?${params.toString()}`,
              {
                method: "POST",
                headers: this.getHeaders(),
                body: JSON.stringify({ features, queryId }),
              },
            ),
          handle: async (response, { had404 }) => {
            if (!response.ok) {
              const text = await response.text();
              const shouldRefreshQueryIds =
                (response.status === 400 || response.status === 422) && isQueryIdMismatch(text);
              return finishCandidate({
                success: false,
                error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
                had404: had404 || shouldRefreshQueryIds,
              });
            }

            const data = await decodeResponse(
              response,
              SearchTimelineResponseSchema,
              "SearchTimeline",
            );

            if (data.errors && data.errors.length > 0) {
              const shouldRefreshQueryIds = data.errors.some(
                (error) => error.extensions?.code === "GRAPHQL_VALIDATION_FAILED",
              );
              return finishCandidate({
                success: false,
                error: data.errors.map((e) => e.message).join(", "),
                had404: had404 || shouldRefreshQueryIds,
              });
            }

            const instructions =
              data.data?.search_by_raw_query?.search_timeline?.timeline?.instructions;
            const pageTweets = parseTweetsFromInstructions(instructions, {
              quoteDepth: this.quoteDepth,
              includeRaw,
            });
            const pageNextCursor = extractCursorFromInstructions(instructions);

            return finishCandidate({
              success: true,
              tweets: pageTweets,
              cursor: pageNextCursor,
              had404,
            });
          },
        });
        return settleQueryIdAttempt(sequence, "Unknown error fetching search results");
      };

      const unlimited = limit === Number.POSITIVE_INFINITY;
      while (tweets.length < limit) {
        const pageCount = unlimited ? pageSize : Math.min(pageSize, limit - tweets.length);
        const { result: page } = await this.withRefreshedQueryIdsOn404(
          () => fetchPage(pageCount, cursor),
          failedWith404,
        );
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
  }

  return TwitterClientSearch;
}
