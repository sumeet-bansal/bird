import { z } from "zod";
import { GraphqlErrorSchema, GraphqlErrorsEnvelopeSchema } from "./graphql-schemas.js";

/**
 * Response schemas for the write operations: posting, media upload, engagement, bookmarks, and
 * follow. Each describes only the fields its caller reads; every field may be absent or null and
 * objects stay loose, so a field X adds, drops, or nulls costs nothing. GraphQL nulls a field that
 * failed beside its `errors`, and the callers treat null like absent. The tweet and user a
 * mutation returns are described here rather than with the shared GraphQL node schemas: the write
 * has already taken effect, so a field the caller never reads must not turn its success into a
 * failure. `bun scripts/check-archive-schemas.ts` checks these schemas against whatever the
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
    id_str: z.string().nullish(),
    id: z.union([z.string(), z.number()]).nullish(),
    // v1.1 REST errors carry the same `message` and `code` as GraphQL errors.
    errors: z.array(GraphqlErrorSchema).nullish(),
  })
  .loose();

/**
 * FavoriteTweet, UnfavoriteTweet, CreateRetweet, DeleteRetweet, CreateBookmark, and
 * DeleteBookmark: the caller reads `errors`, and whether `data` names a result (such as
 * `{ "tweet_bookmark_delete": "Done" }`), never what the result holds.
 */
export const TweetMutationResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z.object({}).loose().nullish(),
});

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
    id_str: z.string().nullish(),
    screen_name: z.string().nullish(),
    errors: z.array(GraphqlErrorSchema).nullish(),
  })
  .loose();

/** media/upload.json INIT: the new media id, as a string, a number, or both. */
export const MediaUploadInitResponseSchema = z
  .object({
    media_id_string: z.string().nullish(),
    media_id: z.union([z.string(), z.number()]).nullish(),
  })
  .loose();

const MediaProcessingInfoSchema = z
  .object({
    state: z.string().nullish(),
    check_after_secs: z.number().nullish(),
    error: z
      .object({ message: z.string().nullish(), name: z.string().nullish() })
      .loose()
      .nullish(),
  })
  .loose();
export type MediaProcessingInfo = z.output<typeof MediaProcessingInfoSchema>;

/** media/upload.json FINALIZE and STATUS: processing state, absent once an image is ready. */
export const MediaUploadProcessingResponseSchema = z
  .object({ processing_info: MediaProcessingInfoSchema.nullish() })
  .loose();
