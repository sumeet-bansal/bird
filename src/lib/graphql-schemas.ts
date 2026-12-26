import { z } from "zod";

/**
 * Schemas for the GraphQL node shapes many X operations share. They are permissive by design:
 * every field may be absent or null, objects keep fields the schema doesn't name, and enum-like
 * strings stay open, so a field X adds, drops, or nulls costs nothing. GraphQL nulls a field whose
 * resolver failed and reports why in `errors`, and the readers treat null like absent. The one
 * closed set is media `type`, which `TweetMedia` depends on; a string outside it fails the node.
 * The named fields are the ones bird reads plus a few Draft.js and entry fields (`mutability`,
 * `inlineStyleRanges`, `sortIndex`) that the archive shows with fixed types.
 * `bun scripts/check-archive-schemas.ts` validates them against the local response archive.
 */

const TextHolderSchema = z.object({ text: z.string().nullish() }).loose();

/** Text that X places under `text`, `richtext.text`, or `rich_text.text`. */
const RichTextFieldsSchema = z
  .object({
    text: z.string().nullish(),
    richtext: TextHolderSchema.nullish(),
    rich_text: TextHolderSchema.nullish(),
  })
  .loose();

const MediaSizeSchema = z
  .object({ w: z.number().nullish(), h: z.number().nullish(), resize: z.string().nullish() })
  .loose();

const GraphqlMediaEntitySchema = z
  .object({
    id_str: z.string().nullish(),
    media_url_https: z.string().nullish(),
    type: z.enum(["photo", "video", "animated_gif"]).nullish(),
    url: z.string().nullish(),
    expanded_url: z.string().nullish(),
    sizes: z
      .object({
        thumb: MediaSizeSchema.nullish(),
        small: MediaSizeSchema.nullish(),
        medium: MediaSizeSchema.nullish(),
        large: MediaSizeSchema.nullish(),
      })
      .loose()
      .nullish(),
    video_info: z
      .object({
        duration_millis: z.number().nullish(),
        variants: z
          .array(
            z
              .object({
                bitrate: z.number().nullish(),
                content_type: z.string().nullish(),
                url: z.string().nullish(),
              })
              .loose(),
          )
          .nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();
export type GraphqlMediaEntity = z.output<typeof GraphqlMediaEntitySchema>;

const MediaListSchema = z.object({ media: z.array(GraphqlMediaEntitySchema).nullish() }).loose();

export const GraphqlUserResultSchema = z
  .object({
    __typename: z.string().nullish(),
    rest_id: z.string().nullish(),
    id: z.string().nullish(),
    is_blue_verified: z.boolean().nullish(),
    /** The wrapped user of a `UserWithVisibilityResults`. */
    get user(): z.ZodOptional<z.ZodNullable<typeof GraphqlUserResultSchema>> {
      return GraphqlUserResultSchema.nullish();
    },
    legacy: z
      .object({
        screen_name: z.string().nullish(),
        name: z.string().nullish(),
        description: z.string().nullish(),
        followers_count: z.number().nullish(),
        friends_count: z.number().nullish(),
        statuses_count: z.number().nullish(),
        location: z.string().nullish(),
        url: z.string().nullish(),
        profile_image_url_https: z.string().nullish(),
        created_at: z.string().nullish(),
        entities: z
          .object({
            url: z
              .object({
                urls: z.array(z.object({ expanded_url: z.string().nullish() }).loose()).nullish(),
              })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    core: z
      .object({
        screen_name: z.string().nullish(),
        name: z.string().nullish(),
        created_at: z.string().nullish(),
      })
      .loose()
      .nullish(),
    avatar: z.object({ image_url: z.string().nullish() }).loose().nullish(),
    location: z.object({ location: z.string().nullish() }).loose().nullish(),
  })
  .loose();

const ContentStateEntityValueSchema = z
  .object({
    type: z.string().nullish(),
    mutability: z.string().nullish(),
    data: z
      .object({
        markdown: z.string().nullish(),
        url: z.string().nullish(),
        tweetId: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();
export type ContentStateEntityValue = z.output<typeof ContentStateEntityValueSchema>;

/** Draft.js content state of an X Article: text blocks plus the entities they reference. */
const ContentStateSchema = z
  .object({
    blocks: z
      .array(
        z
          .object({
            key: z.string().nullish(),
            type: z.string().nullish(),
            text: z.string().nullish(),
            data: z.object({}).loose().nullish(),
            entityRanges: z
              .array(
                z
                  .object({
                    key: z.number().nullish(),
                    offset: z.number().nullish(),
                    length: z.number().nullish(),
                  })
                  .loose(),
              )
              .nullish(),
            inlineStyleRanges: z
              .array(
                z
                  .object({
                    offset: z.number().nullish(),
                    length: z.number().nullish(),
                    style: z.string().nullish(),
                  })
                  .loose(),
              )
              .nullish(),
          })
          .loose(),
      )
      .nullish(),
    entityMap: z
      .union([
        z.array(
          z
            .object({
              key: z.string().nullish(),
              value: ContentStateEntityValueSchema.nullish(),
            })
            .loose(),
        ),
        z.record(z.string(), ContentStateEntityValueSchema),
      ])
      .nullish(),
  })
  .loose();
export type ContentState = z.output<typeof ContentStateSchema>;
export type ContentBlock = NonNullable<ContentState["blocks"]>[number];

const ArticleItemSchema = z
  .object({ text: z.string().nullish(), content: RichTextFieldsSchema.nullish() })
  .loose();

/** The text-bearing fields an article carries at its top level and in `article_results.result`. */
const ArticleBodyFields = {
  title: z.string().nullish(),
  preview_text: z.string().nullish(),
  plain_text: z.string().nullish(),
  text: z.string().nullish(),
  richtext: TextHolderSchema.nullish(),
  rich_text: TextHolderSchema.nullish(),
  body: RichTextFieldsSchema.nullish(),
  content: z
    .object({
      text: z.string().nullish(),
      richtext: TextHolderSchema.nullish(),
      rich_text: TextHolderSchema.nullish(),
      items: z.array(ArticleItemSchema).nullish(),
    })
    .loose()
    .nullish(),
  sections: z.array(z.object({ items: z.array(ArticleItemSchema).nullish() }).loose()).nullish(),
};

export const GraphqlTweetResultSchema = z
  .object({
    __typename: z.string().nullish(),
    rest_id: z.string().nullish(),
    // Relative to the signed-in account: true when Twitter would offer it a Translate button.
    is_translatable: z.boolean().nullish(),
    // A TweetUnavailable result's label, such as "NsfwLoggedOut".
    reason: z.string().nullish(),
    // A TweetTombstone result's display text, the only signal of why the tweet is gone.
    tombstone: z.object({ text: TextHolderSchema.nullish() }).loose().nullish(),
    legacy: z
      .object({
        full_text: z.string().nullish(),
        // Twitter's detected language: a BCP 47 code, or "und", "zxx" or "qme" for none.
        lang: z.string().nullish(),
        created_at: z.string().nullish(),
        reply_count: z.number().nullish(),
        retweet_count: z.number().nullish(),
        favorite_count: z.number().nullish(),
        conversation_id_str: z.string().nullish(),
        // Null or absent: the tweet is not a reply.
        in_reply_to_status_id_str: z.string().nullish(),
        entities: MediaListSchema.nullish(),
        extended_entities: MediaListSchema.nullish(),
      })
      .loose()
      .nullish(),
    core: z
      .object({
        user_results: z.object({ result: GraphqlUserResultSchema.nullish() }).loose().nullish(),
      })
      .loose()
      .nullish(),
    note_tweet: z
      .object({
        note_tweet_results: z
          .object({
            result: z
              .object({
                text: z.string().nullish(),
                richtext: TextHolderSchema.nullish(),
                rich_text: TextHolderSchema.nullish(),
                content: RichTextFieldsSchema.nullish(),
              })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    article: z
      .object({
        ...ArticleBodyFields,
        article_results: z
          .object({
            result: z
              .object({ ...ArticleBodyFields, content_state: ContentStateSchema.nullish() })
              .loose()
              .nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    /** The wrapped tweet of a `TweetWithVisibilityResults`. */
    get tweet(): z.ZodOptional<z.ZodNullable<typeof GraphqlTweetResultSchema>> {
      return GraphqlTweetResultSchema.nullish();
    },
    get quoted_status_result(): z.ZodOptional<
      z.ZodNullable<
        z.ZodObject<
          { result: z.ZodOptional<z.ZodNullable<typeof GraphqlTweetResultSchema>> },
          z.core.$loose
        >
      >
    > {
      return z.object({ result: GraphqlTweetResultSchema.nullish() }).loose().nullish();
    },
  })
  .loose();
export type GraphqlTweetResult = z.output<typeof GraphqlTweetResultSchema>;

/** The `itemContent` of a timeline item: a tweet, a user, or another kind bird skips. */
const TimelineItemContentSchema = z
  .object({
    __typename: z.string().nullish(),
    itemType: z.string().nullish(),
    tweet_results: z.object({ result: GraphqlTweetResultSchema.nullish() }).loose().nullish(),
    user_results: z.object({ result: GraphqlUserResultSchema.nullish() }).loose().nullish(),
  })
  .loose();

const TimelineItemSchema = z.object({ itemContent: TimelineItemContentSchema.nullish() }).loose();

/** One element of a module entry's `items`, which nests its content in several ways. */
const TimelineModuleItemSchema = z
  .object({
    entryId: z.string().nullish(),
    item: TimelineItemSchema.nullish(),
    itemContent: TimelineItemContentSchema.nullish(),
    content: TimelineItemSchema.nullish(),
  })
  .loose();

export const TimelineEntrySchema = z
  .object({
    entryId: z.string().nullish(),
    sortIndex: z.string().nullish(),
    content: z
      .object({
        entryType: z.string().nullish(),
        __typename: z.string().nullish(),
        cursorType: z.string().nullish(),
        value: z.string().nullish(),
        itemContent: TimelineItemContentSchema.nullish(),
        item: TimelineItemSchema.nullish(),
        items: z.array(TimelineModuleItemSchema).nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();
export type TimelineEntry = z.output<typeof TimelineEntrySchema>;

/**
 * A timeline instruction. Its entries stay unknown so each is decoded on its own with
 * `TimelineEntrySchema`: one malformed entry costs that entry, never the page.
 */
export const TimelineInstructionSchema = z
  .object({
    type: z.string().nullish(),
    entries: z.array(z.unknown()).nullish(),
    entry: z.unknown().nullish(),
  })
  .loose();
export type TimelineInstruction = z.output<typeof TimelineInstructionSchema>;

export const GraphqlErrorSchema = z
  .object({
    message: z.string().nullish(),
    /** Usually a number; the archive holds string codes too. */
    code: z.union([z.number(), z.string()]).nullish(),
    extensions: z.object({}).loose().nullish(),
  })
  .loose();
export type GraphqlError = z.output<typeof GraphqlErrorSchema>;

/** The `errors` array a GraphQL response carries beside (or instead of) its `data`. */
export const GraphqlErrorsEnvelopeSchema = z
  .object({ errors: z.array(GraphqlErrorSchema).nullish() })
  .loose();
