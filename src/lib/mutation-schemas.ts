import { z } from "zod";
import { GraphqlErrorSchema, GraphqlErrorsEnvelopeSchema } from "./graphql-schemas.js";

/**
 * Response schemas for the write operations: posting, media upload, engagement, bookmarks, and
 * follow. Each describes only the fields its caller reads, with every field optional and objects
 * loose, so a field X adds or drops costs nothing. The tweet and user a mutation returns are
 * described here rather than with the shared GraphQL node schemas: the write has already taken
 * effect, so a field the caller never reads must not turn its success into a failure. GraphQL
 * fields on the read path are nullish, since GraphQL nulls a field that failed beside its
 * `errors`. `bun scripts/check-archive-schemas.ts` checks these schemas against whatever the
 * response archive holds; it checks each `tweet_results` and `user_results` node it finds, such as
 * CreateTweet's new tweet, against the shared node schemas too.
 */

/** CreateTweet: the new tweet's id, or the `errors` X returns beside an empty `data`. */
export const CreateTweetResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      create_tweet: z
        .object({
          tweet_results: z
            .object({
              result: z.object({ rest_id: z.string().nullish() }).loose().nullish(),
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

/** v1.1 `statuses/update.json`, the CreateTweet fallback: the posted tweet, or `errors`. */
export const StatusUpdateResponseSchema = z
  .object({
    id_str: z.string().optional(),
    id: z.union([z.string(), z.number()]).optional(),
    // v1.1 REST errors carry the same `message` and `code` as GraphQL errors.
    errors: z.array(GraphqlErrorSchema).optional(),
  })
  .loose();

/**
 * FavoriteTweet, UnfavoriteTweet, CreateRetweet, DeleteRetweet, CreateBookmark, and
 * DeleteBookmark: the caller reads only `errors`.
 */
export const TweetMutationResponseSchema = GraphqlErrorsEnvelopeSchema;

/** CreateFriendship and DestroyFriendship over GraphQL: the affected user, or `errors`. */
export const FriendshipMutationResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      user: z
        .object({
          result: z
            .object({
              rest_id: z.string().nullish(),
              legacy: z.object({ screen_name: z.string().nullish() }).loose().nullish(),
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

/** v1.1 `friendships/create.json` and `destroy.json`: the affected user, or `errors`. */
export const FriendshipsRestResponseSchema = z
  .object({
    id_str: z.string().optional(),
    screen_name: z.string().optional(),
    errors: z.array(GraphqlErrorSchema).optional(),
  })
  .loose();

/** media/upload.json INIT: the new media id, as a string, a number, or both. */
export const MediaUploadInitResponseSchema = z
  .object({
    media_id_string: z.string().optional(),
    media_id: z.union([z.string(), z.number()]).optional(),
  })
  .loose();

const MediaProcessingInfoSchema = z
  .object({
    state: z.string().optional(),
    check_after_secs: z.number().optional(),
    error: z
      .object({ message: z.string().optional(), name: z.string().optional() })
      .loose()
      .optional(),
  })
  .loose();
export type MediaProcessingInfo = z.output<typeof MediaProcessingInfoSchema>;

/** media/upload.json FINALIZE and STATUS: processing state, absent once an image is ready. */
export const MediaUploadProcessingResponseSchema = z
  .object({ processing_info: MediaProcessingInfoSchema.optional() })
  .loose();
