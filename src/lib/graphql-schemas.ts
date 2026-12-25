import { z } from "zod";

/**
 * Schemas for the GraphQL node shapes many X operations share. They are permissive by design:
 * every field is optional, objects keep fields the schema doesn't name, and enum-like strings
 * stay open, so a field X adds or drops costs nothing. The one closed set is media `type`, which
 * `TweetMedia` depends on; a value outside it fails the node. The named fields are the ones bird
 * reads plus a few Draft.js and entry fields (`mutability`, `inlineStyleRanges`, `sortIndex`) that
 * the archive shows with fixed types. `bun scripts/check-archive-schemas.ts` validates them
 * against the local response archive.
 */

const TextHolderSchema = z.object({ text: z.string().optional() }).loose();

/** Text that X places under `text`, `richtext.text`, or `rich_text.text`. */
const RichTextFieldsSchema = z
  .object({
    text: z.string().optional(),
    richtext: TextHolderSchema.optional(),
    rich_text: TextHolderSchema.optional(),
  })
  .loose();

const MediaSizeSchema = z
  .object({ w: z.number().optional(), h: z.number().optional(), resize: z.string().optional() })
  .loose();

export const GraphqlMediaEntitySchema = z
  .object({
    id_str: z.string().optional(),
    media_url_https: z.string().optional(),
    type: z.enum(["photo", "video", "animated_gif"]).optional(),
    url: z.string().optional(),
    expanded_url: z.string().optional(),
    sizes: z
      .object({
        thumb: MediaSizeSchema.optional(),
        small: MediaSizeSchema.optional(),
        medium: MediaSizeSchema.optional(),
        large: MediaSizeSchema.optional(),
      })
      .loose()
      .optional(),
    video_info: z
      .object({
        duration_millis: z.number().optional(),
        variants: z
          .array(
            z
              .object({
                bitrate: z.number().optional(),
                content_type: z.string().optional(),
                url: z.string().optional(),
              })
              .loose(),
          )
          .optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
export type GraphqlMediaEntity = z.output<typeof GraphqlMediaEntitySchema>;

const MediaListSchema = z.object({ media: z.array(GraphqlMediaEntitySchema).optional() }).loose();

export const GraphqlUserResultSchema = z
  .object({
    __typename: z.string().optional(),
    rest_id: z.string().optional(),
    id: z.string().optional(),
    is_blue_verified: z.boolean().optional(),
    /** The wrapped user of a `UserWithVisibilityResults`. */
    get user(): z.ZodOptional<typeof GraphqlUserResultSchema> {
      return GraphqlUserResultSchema.optional();
    },
    legacy: z
      .object({
        screen_name: z.string().optional(),
        name: z.string().optional(),
        description: z.string().optional(),
        followers_count: z.number().optional(),
        friends_count: z.number().optional(),
        statuses_count: z.number().optional(),
        location: z.string().optional(),
        url: z.string().optional(),
        profile_image_url_https: z.string().optional(),
        created_at: z.string().optional(),
        entities: z
          .object({
            url: z
              .object({
                urls: z.array(z.object({ expanded_url: z.string().optional() }).loose()).optional(),
              })
              .loose()
              .optional(),
          })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
    core: z
      .object({
        screen_name: z.string().optional(),
        name: z.string().optional(),
        created_at: z.string().optional(),
      })
      .loose()
      .optional(),
    avatar: z.object({ image_url: z.string().optional() }).loose().optional(),
    location: z.object({ location: z.string().optional() }).loose().optional(),
  })
  .loose();
export type GraphqlUserResult = z.output<typeof GraphqlUserResultSchema>;

const ContentStateEntityValueSchema = z
  .object({
    type: z.string().optional(),
    mutability: z.string().optional(),
    data: z
      .object({
        markdown: z.string().optional(),
        url: z.string().optional(),
        tweetId: z.string().optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
export type ContentStateEntityValue = z.output<typeof ContentStateEntityValueSchema>;

/** Draft.js content state of an X Article: text blocks plus the entities they reference. */
export const ContentStateSchema = z
  .object({
    blocks: z
      .array(
        z
          .object({
            key: z.string().optional(),
            type: z.string().optional(),
            text: z.string().optional(),
            data: z.object({}).loose().optional(),
            entityRanges: z
              .array(
                z
                  .object({
                    key: z.number().optional(),
                    offset: z.number().optional(),
                    length: z.number().optional(),
                  })
                  .loose(),
              )
              .optional(),
            inlineStyleRanges: z
              .array(
                z
                  .object({
                    offset: z.number().optional(),
                    length: z.number().optional(),
                    style: z.string().optional(),
                  })
                  .loose(),
              )
              .optional(),
          })
          .loose(),
      )
      .optional(),
    entityMap: z
      .union([
        z.array(
          z
            .object({
              key: z.string().optional(),
              value: ContentStateEntityValueSchema.optional(),
            })
            .loose(),
        ),
        z.record(z.string(), ContentStateEntityValueSchema),
      ])
      .optional(),
  })
  .loose();
export type ContentState = z.output<typeof ContentStateSchema>;
export type ContentBlock = NonNullable<ContentState["blocks"]>[number];

const ArticleItemSchema = z
  .object({ text: z.string().optional(), content: RichTextFieldsSchema.optional() })
  .loose();

/** The text-bearing fields an article carries at its top level and in `article_results.result`. */
const ArticleBodyFields = {
  title: z.string().optional(),
  preview_text: z.string().optional(),
  plain_text: z.string().optional(),
  text: z.string().optional(),
  richtext: TextHolderSchema.optional(),
  rich_text: TextHolderSchema.optional(),
  body: RichTextFieldsSchema.optional(),
  content: z
    .object({
      text: z.string().optional(),
      richtext: TextHolderSchema.optional(),
      rich_text: TextHolderSchema.optional(),
      items: z.array(ArticleItemSchema).optional(),
    })
    .loose()
    .optional(),
  sections: z.array(z.object({ items: z.array(ArticleItemSchema).optional() }).loose()).optional(),
};

export const GraphqlTweetResultSchema = z
  .object({
    __typename: z.string().optional(),
    rest_id: z.string().optional(),
    legacy: z
      .object({
        full_text: z.string().optional(),
        created_at: z.string().optional(),
        reply_count: z.number().optional(),
        retweet_count: z.number().optional(),
        favorite_count: z.number().optional(),
        conversation_id_str: z.string().optional(),
        // Null or absent: the tweet is not a reply.
        in_reply_to_status_id_str: z.string().nullish(),
        entities: MediaListSchema.optional(),
        extended_entities: MediaListSchema.optional(),
      })
      .loose()
      .optional(),
    core: z
      .object({
        user_results: z.object({ result: GraphqlUserResultSchema.optional() }).loose().optional(),
      })
      .loose()
      .optional(),
    note_tweet: z
      .object({
        note_tweet_results: z
          .object({
            result: z
              .object({
                text: z.string().optional(),
                richtext: TextHolderSchema.optional(),
                rich_text: TextHolderSchema.optional(),
                content: RichTextFieldsSchema.optional(),
              })
              .loose()
              .optional(),
          })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
    article: z
      .object({
        ...ArticleBodyFields,
        article_results: z
          .object({
            result: z
              .object({ ...ArticleBodyFields, content_state: ContentStateSchema.optional() })
              .loose()
              .optional(),
          })
          .loose()
          .optional(),
      })
      .loose()
      .optional(),
    /** The wrapped tweet of a `TweetWithVisibilityResults`. */
    get tweet(): z.ZodOptional<typeof GraphqlTweetResultSchema> {
      return GraphqlTweetResultSchema.optional();
    },
    get quoted_status_result(): z.ZodOptional<
      z.ZodObject<{ result: z.ZodOptional<typeof GraphqlTweetResultSchema> }, z.core.$loose>
    > {
      return z.object({ result: GraphqlTweetResultSchema.optional() }).loose().optional();
    },
  })
  .loose();
export type GraphqlTweetResult = z.output<typeof GraphqlTweetResultSchema>;

/** The `itemContent` of a timeline item: a tweet, a user, or another kind bird skips. */
const TimelineItemContentSchema = z
  .object({
    __typename: z.string().optional(),
    itemType: z.string().optional(),
    tweet_results: z.object({ result: GraphqlTweetResultSchema.optional() }).loose().optional(),
    user_results: z.object({ result: GraphqlUserResultSchema.optional() }).loose().optional(),
  })
  .loose();

const TimelineItemSchema = z.object({ itemContent: TimelineItemContentSchema.optional() }).loose();

/** One element of a module entry's `items`, which nests its content in several ways. */
const TimelineModuleItemSchema = z
  .object({
    entryId: z.string().optional(),
    item: TimelineItemSchema.optional(),
    itemContent: TimelineItemContentSchema.optional(),
    content: TimelineItemSchema.optional(),
  })
  .loose();

export const TimelineEntrySchema = z
  .object({
    entryId: z.string().optional(),
    sortIndex: z.string().optional(),
    content: z
      .object({
        entryType: z.string().optional(),
        __typename: z.string().optional(),
        cursorType: z.string().optional(),
        value: z.string().optional(),
        itemContent: TimelineItemContentSchema.optional(),
        item: TimelineItemSchema.optional(),
        items: z.array(TimelineModuleItemSchema).optional(),
      })
      .loose()
      .optional(),
  })
  .loose();
export type TimelineEntry = z.output<typeof TimelineEntrySchema>;

/**
 * A timeline instruction. Its entries stay unknown so each is decoded on its own with
 * `TimelineEntrySchema`: one malformed entry costs that entry, never the page.
 */
export const TimelineInstructionSchema = z
  .object({
    type: z.string().optional(),
    entries: z.array(z.unknown()).optional(),
    entry: z.unknown().optional(),
  })
  .loose();
export type TimelineInstruction = z.output<typeof TimelineInstructionSchema>;

export const GraphqlErrorSchema = z
  .object({
    message: z.string().optional(),
    /** Usually a number; the archive holds string codes too. */
    code: z.union([z.number(), z.string()]).optional(),
    extensions: z.object({}).loose().optional(),
  })
  .loose();
export type GraphqlError = z.output<typeof GraphqlErrorSchema>;

/** The `errors` array a GraphQL response carries beside (or instead of) its `data`. */
export const GraphqlErrorsEnvelopeSchema = z
  .object({ errors: z.array(GraphqlErrorSchema).optional() })
  .loose();
