import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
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

      const parseResponse = async (response: Response): Promise<BookmarkMutationResult> => {
        if (!response.ok) {
          const text = await response.text();
          return { success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
        }

        const data = (await response.json()) as { errors?: Array<{ message: string }> };
        if (data.errors && data.errors.length > 0) {
          return { success: false, error: data.errors.map((e) => e.message).join(", ") };
        }

        return { success: true };
      };

      try {
        return parseResponse(
          await this.postGraphqlMutation("DeleteBookmark", buildBody, buildHeaders),
        );
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }
  }

  return TwitterClientBookmarks;
}
