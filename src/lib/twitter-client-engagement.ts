import { DecodeError, decodeResponse } from "./decode.js";
import type { GraphqlError } from "./graphql-schemas.js";
import { TweetMutationResponseSchema } from "./mutation-schemas.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import type { OperationName } from "./twitter-client-constants.js";
import type { BookmarkMutationResult } from "./twitter-client-types.js";

/**
 * How X refuses a like or an unlike whose end state already holds, by v1.1 error code or in words:
 * 139 is "You have already favorited this status", 144 a status that isn't among the likes or is
 * gone, which no like can be left on. The archive holds no such answer to check either against.
 */
const ALREADY_DONE: Partial<Record<OperationName, { code: number; says: RegExp }>> = {
  FavoriteTweet: { code: 139, says: /already favorited/i },
  UnfavoriteTweet: { code: 144, says: /not found in .*(?:favorites|likes)/i },
};

/** Whether every error only says that what the mutation asks for is so already. */
function isAlreadyDone(operationName: OperationName, errors: GraphqlError[]): boolean {
  const already = ALREADY_DONE[operationName];
  return (
    already !== undefined &&
    errors.every(
      ({ code, message }) => Number(code) === already.code || already.says.test(message ?? ""),
    )
  );
}

/**
 * The result of a like, retweet, or bookmark mutation's response. It succeeded when X named a
 * result in `data`, or refused only because the tweet is already as asked. A body with neither a
 * result nor an error is no answer, and throws a `DecodeError` like any other unreadable one.
 */
export async function parseTweetMutationResponse(
  operationName: OperationName,
  response: Response,
): Promise<BookmarkMutationResult> {
  if (!response.ok) {
    const text = await response.text();
    return { success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
  }

  const data = await decodeResponse(response, TweetMutationResponseSchema, operationName);
  if (data.errors && data.errors.length > 0) {
    return isAlreadyDone(operationName, data.errors)
      ? { success: true }
      : { success: false, error: data.errors.map((e) => e.message).join(", ") };
  }
  if (!Object.values(data.data ?? {}).some((result) => result !== null && result !== undefined)) {
    throw new DecodeError(operationName, "response names no result");
  }

  return { success: true };
}

export interface TwitterClientEngagementMethods {
  /** Like a tweet. */
  like(tweetId: string): Promise<BookmarkMutationResult>;
  /** Remove a like from a tweet. */
  unlike(tweetId: string): Promise<BookmarkMutationResult>;
  /** Retweet a tweet. */
  retweet(tweetId: string): Promise<BookmarkMutationResult>;
  /** Remove a retweet. */
  unretweet(tweetId: string): Promise<BookmarkMutationResult>;
  /** Bookmark a tweet. */
  bookmark(tweetId: string): Promise<BookmarkMutationResult>;
}

export function withEngagement<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientEngagementMethods> {
  abstract class TwitterClientEngagement extends Base {
    /** One request: no lookup of the account comes first, since X has locked accounts over bursts. */
    private async performEngagementMutation(
      operationName: OperationName,
      tweetId: string,
    ): Promise<BookmarkMutationResult> {
      const variables =
        operationName === "DeleteRetweet"
          ? { tweet_id: tweetId, source_tweet_id: tweetId }
          : { tweet_id: tweetId };
      const buildBody = (queryId: string) => JSON.stringify({ variables, queryId });
      const buildHeaders = () => ({
        ...this.getHeaders(),
        referer: `https://x.com/i/status/${tweetId}`,
      });

      try {
        return await parseTweetMutationResponse(
          operationName,
          await this.postGraphqlMutation(operationName, buildBody, buildHeaders),
        );
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    /** Like a tweet. */
    async like(tweetId: string): Promise<BookmarkMutationResult> {
      return this.performEngagementMutation("FavoriteTweet", tweetId);
    }

    /** Remove a like from a tweet. */
    async unlike(tweetId: string): Promise<BookmarkMutationResult> {
      return this.performEngagementMutation("UnfavoriteTweet", tweetId);
    }

    /** Retweet a tweet. */
    async retweet(tweetId: string): Promise<BookmarkMutationResult> {
      return this.performEngagementMutation("CreateRetweet", tweetId);
    }

    /** Remove a retweet. */
    async unretweet(tweetId: string): Promise<BookmarkMutationResult> {
      return this.performEngagementMutation("DeleteRetweet", tweetId);
    }

    /** Bookmark a tweet. */
    async bookmark(tweetId: string): Promise<BookmarkMutationResult> {
      return this.performEngagementMutation("CreateBookmark", tweetId);
    }
  }

  return TwitterClientEngagement;
}
