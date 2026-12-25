// ABOUTME: Mixin for Twitter Lists GraphQL operations.
// ABOUTME: Provides methods to fetch user's owned lists, memberships, and list timelines.

import { z } from "zod";
import { decodeResponse, summarizeIssues, validate } from "./decode.js";
import {
  GraphqlErrorsEnvelopeSchema,
  GraphqlUserResultSchema,
  TimelineInstructionSchema,
} from "./graphql-schemas.js";
import type {
  AbstractConstructor,
  Mixin,
  QueryIdAttemptResult,
  QueryIdCandidateOutcome,
  TwitterClientBase,
} from "./twitter-client-base.js";
import {
  failedWith404,
  finishCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildListsFeatures } from "./twitter-client-features.js";
import type {
  TimelineFetchOptions,
  TimelinePaginationOptions,
} from "./twitter-client-timelines.js";
import type { ListsResult, SearchResult, TweetData, TwitterList } from "./twitter-client-types.js";
import {
  extractCursorFromInstructions,
  parseTweetsFromInstructions,
} from "./twitter-client-utils.js";

export interface TwitterClientListMethods {
  getOwnedLists(count?: number): Promise<ListsResult>;
  getListMemberships(count?: number): Promise<ListsResult>;
  getListTimeline(
    listId: string,
    count?: number,
    options?: TimelineFetchOptions,
  ): Promise<SearchResult>;
  getAllListTimeline(listId: string, options?: TimelinePaginationOptions): Promise<SearchResult>;
}

/**
 * A list node as ListOwnerships and ListMemberships return it, as far as `parseList` reads it.
 * Permissive like the shared node schemas; the field types follow the test fixtures and
 * twitter-openapi's `TwitterList`.
 */
const GraphqlListSchema = z
  .object({
    id_str: z.string().optional(),
    name: z.string().optional(),
    description: z.string().optional(),
    member_count: z.number().optional(),
    subscriber_count: z.number().optional(),
    // A fixture holds null; only `isPrivate` reads it.
    mode: z.string().nullish(),
    // twitter-openapi types it as an integer (epoch milliseconds); the fixtures use ISO strings.
    created_at: z.union([z.number(), z.string()]).optional(),
    user_results: z.object({ result: GraphqlUserResultSchema.optional() }).loose().optional(),
  })
  .loose();
type GraphqlListResult = z.output<typeof GraphqlListSchema>;

/** A timeline entry of a lists timeline, as far as the list it may hold. */
const ListTimelineEntrySchema = z
  .object({
    content: z
      .object({
        itemContent: z.object({ list: GraphqlListSchema.optional() }).loose().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();

/** ListOwnerships and ListMemberships share one envelope: the user's lists timeline. */
const UserListsTimelineResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      user: z
        .object({
          result: z
            .object({
              timeline: z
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
    })
    .loose()
    .nullish(),
});
type UserListsTimelineResponse = z.output<typeof UserListsTimelineResponseSchema>;

export const ListOwnershipsResponseSchema = UserListsTimelineResponseSchema;
export const ListMembershipsResponseSchema = UserListsTimelineResponseSchema;

export const ListLatestTweetsTimelineResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      list: z
        .object({
          tweets_timeline: z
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

/** The variables ListOwnerships and ListMemberships take. */
interface UserListsVariables {
  userId: string;
  count: number;
  isListMembershipShown: boolean;
  isListMemberTargetUserId: string;
}

/** The variables ListLatestTweetsTimeline takes. */
interface ListLatestTweetsTimelineVariables {
  listId: string;
  count: number;
  cursor?: string;
}

function parseList(listResult: GraphqlListResult): TwitterList | null {
  if (!listResult.id_str || !listResult.name) {
    return null;
  }

  const owner = listResult.user_results?.result;
  return {
    id: listResult.id_str,
    name: listResult.name,
    description: listResult.description,
    memberCount: listResult.member_count,
    subscriberCount: listResult.subscriber_count,
    isPrivate: listResult.mode?.toLowerCase() === "private",
    createdAt: listResult.created_at,
    owner: owner
      ? {
          id: owner.rest_id ?? "",
          username: owner.legacy?.screen_name ?? "",
          name: owner.legacy?.name ?? "",
        }
      : undefined,
  };
}

/**
 * The lists in each instruction's `entries`. Each entry is decoded on its own: a malformed entry
 * is skipped with one stderr warning naming its issue paths, never its values.
 */
function parseListsFromResponse(data: UserListsTimelineResponse): TwitterList[] {
  const instructions = data.data?.user?.result?.timeline?.timeline?.instructions ?? [];
  return instructions.flatMap((instruction) =>
    (instruction.entries ?? []).flatMap((entry) => {
      const decoded = validate(ListTimelineEntrySchema, entry);
      if (!decoded.success) {
        console.error(`bird: skipped a malformed list entry (${summarizeIssues(decoded.error)})`);
        return [];
      }
      const listResult = decoded.data.content?.itemContent?.list;
      const parsed = listResult ? parseList(listResult) : null;
      return parsed ? [parsed] : [];
    }),
  );
}

/** Handles one ListOwnerships or ListMemberships response for the query-ID sequence. */
async function handleUserListsResponse(
  response: Response,
  schema: typeof UserListsTimelineResponseSchema,
  label: string,
  had404: boolean,
): Promise<QueryIdCandidateOutcome<QueryIdAttemptResult<{ lists: TwitterList[] }>>> {
  if (!response.ok) {
    const text = await response.text();
    return finishCandidate({
      success: false,
      error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
      had404,
    });
  }

  const data = await decodeResponse(response, schema, label);

  if (data.errors && data.errors.length > 0) {
    return finishCandidate({
      success: false,
      error: data.errors.map((e) => e.message).join(", "),
      had404,
    });
  }

  return finishCandidate({ success: true, lists: parseListsFromResponse(data), had404 });
}

export function withLists<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientListMethods> {
  abstract class TwitterClientLists extends Base {
    private async getListOwnershipsQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("ListOwnerships", ["wQcOSjSQ8NtgxIwvYl1lMg"]);
    }

    private async getListMembershipsQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("ListMemberships", ["BlEXXdARdSeL_0KyKHHvvg"]);
    }

    private async getListTimelineQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("ListLatestTweetsTimeline", ["2TemLyqrMpTeAmysdbnVqw"]);
    }

    /**
     * Get lists owned by the authenticated user
     */
    async getOwnedLists(count = 100): Promise<ListsResult> {
      const userResult = await this.getCurrentUser();
      if (!userResult.success || !userResult.user) {
        return { success: false, error: userResult.error ?? "Could not determine current user" };
      }

      const variables: UserListsVariables = {
        userId: userResult.user.id,
        count,
        isListMembershipShown: true,
        isListMemberTargetUserId: userResult.user.id,
      };

      const features = buildListsFeatures();

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
      });

      const tryOnce = async () =>
        settleQueryIdAttempt(
          await tryQueryIdCandidates<QueryIdAttemptResult<{ lists: TwitterList[] }>>({
            queryIds: await this.getListOwnershipsQueryIds(),
            send: (queryId) =>
              this.fetchWithTimeout(
                `${TWITTER_API_BASE}/${queryId}/ListOwnerships?${params.toString()}`,
                {
                  method: "GET",
                  headers: this.getHeaders(),
                },
              ),
            handle: (response, { had404 }) =>
              handleUserListsResponse(
                response,
                ListOwnershipsResponseSchema,
                "ListOwnerships",
                had404,
              ),
          }),
          "Unknown error fetching owned lists",
        );

      const { result } = await this.withRefreshedQueryIdsOn404(tryOnce, failedWith404);
      if (result.success) {
        return { success: true, lists: result.lists };
      }
      return { success: false, error: result.error };
    }

    /**
     * Get lists the authenticated user is a member of
     */
    async getListMemberships(count = 100): Promise<ListsResult> {
      const userResult = await this.getCurrentUser();
      if (!userResult.success || !userResult.user) {
        return { success: false, error: userResult.error ?? "Could not determine current user" };
      }

      const variables: UserListsVariables = {
        userId: userResult.user.id,
        count,
        isListMembershipShown: true,
        isListMemberTargetUserId: userResult.user.id,
      };

      const features = buildListsFeatures();

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
      });

      const tryOnce = async () =>
        settleQueryIdAttempt(
          await tryQueryIdCandidates<QueryIdAttemptResult<{ lists: TwitterList[] }>>({
            queryIds: await this.getListMembershipsQueryIds(),
            send: (queryId) =>
              this.fetchWithTimeout(
                `${TWITTER_API_BASE}/${queryId}/ListMemberships?${params.toString()}`,
                {
                  method: "GET",
                  headers: this.getHeaders(),
                },
              ),
            handle: (response, { had404 }) =>
              handleUserListsResponse(
                response,
                ListMembershipsResponseSchema,
                "ListMemberships",
                had404,
              ),
          }),
          "Unknown error fetching list memberships",
        );

      const { result } = await this.withRefreshedQueryIdsOn404(tryOnce, failedWith404);
      if (result.success) {
        return { success: true, lists: result.lists };
      }
      return { success: false, error: result.error };
    }

    /**
     * Get tweets from a list timeline
     */
    async getListTimeline(
      listId: string,
      count = 20,
      options: TimelineFetchOptions = {},
    ): Promise<SearchResult> {
      return this.getListTimelinePaged(listId, count, options);
    }

    /**
     * Get all tweets from a list timeline (paginated)
     */
    async getAllListTimeline(
      listId: string,
      options?: TimelinePaginationOptions,
    ): Promise<SearchResult> {
      return this.getListTimelinePaged(listId, Number.POSITIVE_INFINITY, options);
    }

    /**
     * Internal paginated list timeline fetcher
     */
    private async getListTimelinePaged(
      listId: string,
      limit: number,
      options: TimelinePaginationOptions = {},
    ): Promise<SearchResult> {
      const features = buildListsFeatures();
      const pageSize = 20;
      const seen = new Set<string>();
      const tweets: TweetData[] = [];
      let cursor: string | undefined = options.cursor;
      let nextCursor: string | undefined;
      let pagesFetched = 0;
      const { includeRaw = false, maxPages } = options;

      const fetchPage = async (pageCount: number, pageCursor?: string) => {
        const queryIds = await this.getListTimelineQueryIds();

        const variables: ListLatestTweetsTimelineVariables = {
          listId,
          count: pageCount,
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
              `${TWITTER_API_BASE}/${queryId}/ListLatestTweetsTimeline?${params.toString()}`,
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

            const data = await decodeResponse(
              response,
              ListLatestTweetsTimelineResponseSchema,
              "ListLatestTweetsTimeline",
            );

            if (data.errors && data.errors.length > 0) {
              return finishCandidate({
                success: false,
                error: data.errors.map((e) => e.message).join(", "),
                had404,
              });
            }

            const instructions = data.data?.list?.tweets_timeline?.timeline?.instructions;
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
        return settleQueryIdAttempt(sequence, "Unknown error fetching list timeline");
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

  return TwitterClientLists;
}
