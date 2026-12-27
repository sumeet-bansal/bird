import { z } from "zod";
import {
  GraphqlErrorsEnvelopeSchema,
  GraphqlUserResultSchema,
  TimelineInstructionSchema,
} from "./graphql-schemas.js";

/**
 * Response schemas for the user operations: the current account, Following and Followers, the
 * by-handle lookups, and About this account. Like the shared node schemas they are permissive by
 * design: each describes only the path bird reads, every field it names may be absent or null, and
 * objects keep fields the schema doesn't name. GraphQL nulls a field whose resolver failed and
 * reports why in `errors`, so every node from `data` to the node bird reads accepts null and the
 * code reaches the errors check; the shared node schemas inside (`errors`, the user result, the
 * timeline instructions) accept null the same way. The archive holds Following,
 * UserByScreenName, and AboutAccountQuery, which `bun scripts/check-archive-schemas.ts` validates;
 * the account and v1.1 REST schemas, which the archive lacks, follow what the code reads.
 */

/** A v1.1 id that the code reads only when it is a string, or that a v1.1 user object carries as a number. */
const RestIdSchema = z.union([z.string(), z.number()]).nullish();

/** `account/settings.json` and `account/verify_credentials.json`, which name the account in different places. */
export const CurrentUserResponseSchema = z
  .object({
    screen_name: z.string().nullish(),
    name: z.string().nullish(),
    user_id: RestIdSchema,
    user_id_str: z.string().nullish(),
    // `verify_credentials` answers with the user object itself.
    id_str: z.string().nullish(),
    user: z
      .object({
        screen_name: z.string().nullish(),
        name: z.string().nullish(),
        id_str: z.string().nullish(),
        id: RestIdSchema,
      })
      .loose()
      .nullish(),
  })
  .loose();

const RestUserSchema = z
  .object({
    id_str: z.string().nullish(),
    id: RestIdSchema,
    screen_name: z.string().nullish(),
    name: z.string().nullish(),
    description: z.string().nullish(),
    followers_count: z.number().nullish(),
    friends_count: z.number().nullish(),
    verified: z.boolean().nullish(),
    profile_image_url_https: z.string().nullish(),
    created_at: z.string().nullish(),
    // Relative to the signed-in account.
    following: z.boolean().nullish(),
    followed_by: z.boolean().nullish(),
  })
  .loose();
export type RestUser = z.output<typeof RestUserSchema>;

/** A page of v1.1 `friends/list.json` or `followers/list.json`. */
export const RestUserListResponseSchema = z
  .object({
    users: z.array(RestUserSchema).nullish(),
    next_cursor_str: z.string().nullish(),
  })
  .loose();

/** v1.1 `users/show.json`. */
export const UsersShowResponseSchema = z
  .object({
    id_str: z.string().nullish(),
    id: RestIdSchema,
    screen_name: z.string().nullish(),
    name: z.string().nullish(),
  })
  .loose();

/** A GraphQL Following or Followers page: the user's timeline instructions. */
export const FollowListResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      user: z
        .object({
          result: z
            .object({
              timeline: z
                .object({
                  timeline: z
                    .object({ instructions: z.array(TimelineInstructionSchema).nullish() })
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

/** GraphQL UserByScreenName, whose user sits at `data.user.result`. */
export const UserByScreenNameResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      user: z.object({ result: GraphqlUserResultSchema.nullish() }).loose().nullish(),
    })
    .loose()
    .nullish(),
});

/** GraphQL AboutAccountQuery: the "About this account" panel of one user. */
export const AboutAccountQueryResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      user_result_by_screen_name: z
        .object({
          result: z
            .object({
              about_profile: z
                .object({
                  account_based_in: z.string().nullish(),
                  source: z.string().nullish(),
                  created_country_accurate: z.boolean().nullish(),
                  location_accurate: z.boolean().nullish(),
                  learn_more_url: z.string().nullish(),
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
