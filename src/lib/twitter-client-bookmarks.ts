import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { parseTweetMutationResponse } from "./twitter-client-engagement.js";
import type { BookmarkMutationResult } from "./twitter-client-types.js";

export interface TwitterClientBookmarkMethods {
  unbookmark(tweetId: string): Promise<BookmarkMutationResult>;
}

export function withBookmarks<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientBookmarkMethods> {
  abstract class TwitterClientBookmarks extends Base {
    async unbookmark(tweetId: string): Promise<BookmarkMutationResult> {
      // TODO: verify if DeleteBookmark requires client user ID or additional payload fields; add ensureClientUserId() if needed (needs live API test).
      const variables = { tweet_id: tweetId };
      const buildBody = (queryId: string) => JSON.stringify({ variables, queryId });
      const buildHeaders = () => ({
        ...this.getHeaders(),
        referer: `https://x.com/i/status/${tweetId}`,
      });

      try {
        return await parseTweetMutationResponse(
          "DeleteBookmark",
          await this.postGraphqlMutation("DeleteBookmark", buildBody, buildHeaders),
        );
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  return TwitterClientBookmarks;
}
