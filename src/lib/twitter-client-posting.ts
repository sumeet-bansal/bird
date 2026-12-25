import { decodeResponse } from "./decode.js";
import type { GraphqlError } from "./graphql-schemas.js";
import { CreateTweetResponseSchema, StatusUpdateResponseSchema } from "./mutation-schemas.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { TWITTER_STATUS_UPDATE_URL } from "./twitter-client-constants.js";
import { buildTweetCreateFeatures } from "./twitter-client-features.js";
import type { TweetResult } from "./twitter-client-types.js";

/** The `variables` of a CreateTweet request. */
interface CreateTweetVariables {
  tweet_text: string;
  reply?: { in_reply_to_tweet_id: string; exclude_reply_user_ids: string[] };
  dark_request: boolean;
  media: {
    media_entities: Array<{ media_id: string; tagged_users: string[] }>;
    possibly_sensitive: boolean;
  };
  semantic_annotation_ids: string[];
}

/** A `statuses/update.json` request, the CreateTweet fallback. */
interface StatusUpdateInput {
  text: string;
  inReplyToTweetId?: string;
  mediaIds?: string[];
}

export interface TwitterClientPostingMethods {
  tweet(text: string, mediaIds?: string[]): Promise<TweetResult>;
  reply(text: string, replyToTweetId: string, mediaIds?: string[]): Promise<TweetResult>;
}

export function withPosting<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientPostingMethods> {
  abstract class TwitterClientPosting extends Base {
    /**
     * Post a new tweet
     */
    async tweet(text: string, mediaIds?: string[]): Promise<TweetResult> {
      const variables: CreateTweetVariables = {
        tweet_text: text,
        dark_request: false,
        media: {
          media_entities: (mediaIds ?? []).map((id) => ({ media_id: id, tagged_users: [] })),
          possibly_sensitive: false,
        },
        semantic_annotation_ids: [],
      };

      const features = buildTweetCreateFeatures();

      return this.createTweet(variables, features);
    }

    /**
     * Reply to an existing tweet
     */
    async reply(text: string, replyToTweetId: string, mediaIds?: string[]): Promise<TweetResult> {
      const variables: CreateTweetVariables = {
        tweet_text: text,
        reply: {
          in_reply_to_tweet_id: replyToTweetId,
          exclude_reply_user_ids: [],
        },
        dark_request: false,
        media: {
          media_entities: (mediaIds ?? []).map((id) => ({ media_id: id, tagged_users: [] })),
          possibly_sensitive: false,
        },
        semantic_annotation_ids: [],
      };

      const features = buildTweetCreateFeatures();

      return this.createTweet(variables, features);
    }

    private async createTweet(
      variables: CreateTweetVariables,
      features: Record<string, boolean>,
    ): Promise<TweetResult> {
      await this.ensureClientUserId();
      const buildBody = (queryId: string) => JSON.stringify({ variables, features, queryId });

      try {
        const response = await this.postGraphqlMutation("CreateTweet", buildBody, () => ({
          ...this.getHeaders(),
          referer: "https://x.com/compose/post",
        }));

        if (!response.ok) {
          const text = await response.text();
          return {
            success: false,
            error: `HTTP ${response.status}: ${text.slice(0, 200)}`,
          };
        }

        const data = await decodeResponse(response, CreateTweetResponseSchema, "CreateTweet");

        if (data.errors && data.errors.length > 0) {
          const fallback = await this.tryStatusUpdateFallback(data.errors, variables);
          if (fallback) {
            return fallback;
          }
          return {
            success: false,
            error: this.formatErrors(data.errors),
          };
        }

        const tweetId = data.data?.create_tweet?.tweet_results?.result?.rest_id;
        if (tweetId) {
          return {
            success: true,
            tweetId,
          };
        }

        return {
          success: false,
          error: "Tweet created but no ID returned",
        };
      } catch (error) {
        return {
          success: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    }

    private formatErrors(errors: GraphqlError[]): string {
      return errors
        .map((error) =>
          typeof error.code === "number"
            ? `${error.message ?? undefined} (${error.code})`
            : error.message,
        )
        .join(", ");
    }

    private statusUpdateInputFromCreateTweetVariables(
      variables: CreateTweetVariables,
    ): StatusUpdateInput | null {
      const text = variables.tweet_text;
      if (!text) {
        return null;
      }
      const mediaIds = variables.media.media_entities.map((entity) => entity.media_id);
      return {
        text,
        inReplyToTweetId: variables.reply?.in_reply_to_tweet_id,
        mediaIds: mediaIds.length > 0 ? mediaIds : undefined,
      };
    }

    private async postStatusUpdate(input: StatusUpdateInput): Promise<TweetResult> {
      const params = new URLSearchParams();
      params.set("status", input.text);
      if (input.inReplyToTweetId) {
        params.set("in_reply_to_status_id", input.inReplyToTweetId);
        params.set("auto_populate_reply_metadata", "true");
      }
      if (input.mediaIds && input.mediaIds.length > 0) {
        params.set("media_ids", input.mediaIds.join(","));
      }

      try {
        const response = await this.fetchWithTimeout(TWITTER_STATUS_UPDATE_URL, {
          method: "POST",
          headers: {
            ...this.getBaseHeaders(),
            "content-type": "application/x-www-form-urlencoded",
            referer: "https://x.com/compose/post",
          },
          body: params.toString(),
        });

        if (!response.ok) {
          const text = await response.text();
          return { success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
        }

        const data = await decodeResponse(response, StatusUpdateResponseSchema, "statuses/update");

        if (data.errors && data.errors.length > 0) {
          return { success: false, error: this.formatErrors(data.errors) };
        }

        const numericOrStringId = data.id ?? undefined;
        const tweetId =
          data.id_str ?? (numericOrStringId !== undefined ? String(numericOrStringId) : undefined);

        if (tweetId) {
          return { success: true, tweetId };
        }
        return { success: false, error: "Tweet created but no ID returned" };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    private async tryStatusUpdateFallback(
      errors: GraphqlError[],
      variables: CreateTweetVariables,
    ): Promise<TweetResult | null> {
      if (!errors.some((error) => error.code === 226)) {
        return null;
      }
      const input = this.statusUpdateInputFromCreateTweetVariables(variables);
      if (!input) {
        return null;
      }

      const fallback = await this.postStatusUpdate(input);
      if (fallback.success) {
        return fallback;
      }

      return {
        success: false,
        error: `${this.formatErrors(errors)} | fallback: ${fallback.error ?? "Unknown error"}`,
      };
    }
  }

  return TwitterClientPosting;
}
