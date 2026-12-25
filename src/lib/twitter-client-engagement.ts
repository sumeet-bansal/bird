import { decodeResponse } from "./decode.js";
import { TweetMutationResponseSchema } from "./mutation-schemas.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import type { OperationName } from "./twitter-client-constants.js";
import type { BookmarkMutationResult } from "./twitter-client-types.js";

/** The result of a like, retweet, or bookmark mutation's response, from its `errors`. */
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
    return { success: false, error: data.errors.map((e) => e.message).join(", ") };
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
    private async performEngagementMutation(
      operationName: OperationName,
      tweetId: string,
    ): Promise<BookmarkMutationResult> {
      await this.ensureClientUserId();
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
        return parseTweetMutationResponse(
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
