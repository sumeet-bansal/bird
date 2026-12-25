import { z } from "zod";
import { GraphqlErrorsEnvelopeSchema, TimelineInstructionSchema } from "./graphql-schemas.js";

/**
 * Whole-body schemas for the tweet timeline reads: home, user tweets, likes, bookmarks, and
 * bookmark folders. Each describes only the path to its timeline's `instructions` (decoded
 * entry by entry downstream) and the `errors` beside it, and is permissive the way the shared
 * node schemas are: objects stay loose, and every level from `data` down to `instructions` may
 * be absent or null, since GraphQL nulls a field whose resolver failed and the readers treat
 * null like absent. `errors` and the fields of each instruction follow the shared schemas, which
 * accept null the same way. `bun scripts/check-archive-schemas.ts` validates them against the
 * local response archive; BookmarkFolderTimeline's schema follows the code's reads rather than
 * archived bodies.
 */

const InstructionsSchema = z.array(TimelineInstructionSchema).nullish();

/** `{ timeline: { instructions } }`, the holder under bookmarks and user timelines. */
const TimelineHolderSchema = z
  .object({
    timeline: z.object({ instructions: InstructionsSchema }).loose().nullish(),
  })
  .loose();

/** A GraphQL envelope: `data` per operation beside the shared `errors` array. */
function graphqlEnvelope<Data extends z.ZodType>(data: Data) {
  return GraphqlErrorsEnvelopeSchema.extend({ data: data.nullish() });
}

/** HomeTimeline and HomeLatestTimeline: `data.home.home_timeline_urt.instructions`. */
export const HomeTimelineResponseSchema = graphqlEnvelope(
  z
    .object({
      home: z
        .object({
          home_timeline_urt: z.object({ instructions: InstructionsSchema }).loose().nullish(),
        })
        .loose()
        .nullish(),
    })
    .loose(),
);

/** `data.user.result.timeline.timeline.instructions`, the shape of UserTweets and Likes. */
const UserTimelineResponseSchema = graphqlEnvelope(
  z
    .object({
      user: z
        .object({
          result: z.object({ timeline: TimelineHolderSchema.nullish() }).loose().nullish(),
        })
        .loose()
        .nullish(),
    })
    .loose(),
);

export const UserTweetsResponseSchema = UserTimelineResponseSchema;

export const LikesResponseSchema = UserTimelineResponseSchema;
export type LikesResponse = z.output<typeof LikesResponseSchema>;

/** Bookmarks: `data.bookmark_timeline_v2.timeline.instructions`. */
export const BookmarksResponseSchema = graphqlEnvelope(
  z.object({ bookmark_timeline_v2: TimelineHolderSchema.nullish() }).loose(),
);

/** BookmarkFolderTimeline: `data.bookmark_collection_timeline.timeline.instructions`. */
export const BookmarkFolderTimelineResponseSchema = graphqlEnvelope(
  z.object({ bookmark_collection_timeline: TimelineHolderSchema.nullish() }).loose(),
);
