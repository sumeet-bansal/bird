import { z } from "zod";
import { validate } from "../decode.js";
import { GraphqlMediaEntitySchema } from "../graphql-schemas.js";
import { cardFromBindings, mapLink } from "../tweet-references.js";
import {
  isEntityId,
  readableText,
  type Sightings,
  type TombstoneSighting,
  TombstoneKind,
  type TweetFields,
  type TweetSighting,
  type UserFields,
  type UserSighting,
} from "./records.js";
import { carried, mapMedia } from "./tweet-record.js";

/**
 * Reading an answer of Twitter's embed endpoint (`cdn.syndication.twimg.com/tweet-result`), which
 * serves one public tweet without a login. A tweet answer carries the asked tweet and, inside it,
 * its direct reply parent (`parent`), the tweet it quotes (`quoted_tweet`), and the parent's own
 * quoted tweet. It has no thread, no replies, no article text and no viewer flags, and a long
 * post's text stops at 280 characters, which a `note_tweet` object marks.
 */

export const EMBED_HOST = "cdn.syndication.twimg.com";
export const EMBED_PATH = "/tweet-result";

/** What an answer settled about the tweet it was asked for. */
export enum EmbedOutcome {
  /** The tweet itself. */
  Tweet = "tweet",
  /** Twitter withholds the tweet and says why. */
  Tombstone = "tombstone",
  /** No such tweet: HTTP 404. */
  NotFound = "not-found",
}

const UrlEntitySchema = z
  .object({
    url: z.string().nullish(),
    expanded_url: z.string().nullish(),
    display_url: z.string().nullish(),
  })
  .loose();

const EmbedUserSchema = z
  .object({
    id_str: z.string().nullish(),
    screen_name: z.string().nullish(),
    name: z.string().nullish(),
    profile_image_url_https: z.string().nullish(),
    is_blue_verified: z.boolean().nullish(),
    verified: z.boolean().nullish(),
  })
  .loose();

/** Permissive like the GraphQL schemas: every field may be absent or null, and others are kept. */
const EmbedTweetSchema = z
  .object({
    __typename: z.string().nullish(),
    id_str: z.string().nullish(),
    text: z.string().nullish(),
    lang: z.string().nullish(),
    created_at: z.string().nullish(),
    favorite_count: z.number().nullish(),
    retweet_count: z.number().nullish(),
    reply_count: z.number().nullish(),
    conversation_count: z.number().nullish(),
    in_reply_to_status_id_str: z.string().nullish(),
    in_reply_to_user_id_str: z.string().nullish(),
    user: EmbedUserSchema.nullish(),
    entities: z
      .object({
        urls: z.array(UrlEntitySchema).nullish(),
        media: z.array(UrlEntitySchema).nullish(),
      })
      .loose()
      .nullish(),
    mediaDetails: z.array(GraphqlMediaEntitySchema).nullish(),
    // Present on a long post, whose `text` is then its first 280 characters.
    note_tweet: z.object({}).loose().nullish(),
    video: z.object({ viewCount: z.number().nullish() }).loose().nullish(),
    card: z
      .object({
        name: z.string().nullish(),
        url: z.string().nullish(),
        // Keyed by the card's field names.
        binding_values: z
          .record(
            z.string(),
            z
              .object({
                string_value: z.string().nullish(),
                image_value: z.object({ url: z.string().nullish() }).loose().nullish(),
              })
              .loose(),
          )
          .nullish(),
      })
      .loose()
      .nullish(),
    article: z
      .object({
        title: z.string().nullish(),
        preview_text: z.string().nullish(),
        cover_media: z
          .object({
            media_info: z.object({ original_img_url: z.string().nullish() }).loose().nullish(),
          })
          .loose()
          .nullish(),
      })
      .loose()
      .nullish(),
    tombstone: z
      .object({ text: z.object({ text: z.string().nullish() }).loose().nullish() })
      .loose()
      .nullish(),
    get parent(): z.ZodOptional<z.ZodNullable<typeof EmbedTweetSchema>> {
      return EmbedTweetSchema.nullish();
    },
    get quoted_tweet(): z.ZodOptional<z.ZodNullable<typeof EmbedTweetSchema>> {
      return EmbedTweetSchema.nullish();
    },
  })
  .loose();
type EmbedTweet = z.output<typeof EmbedTweetSchema>;

function nonEmpty(value: string | null | undefined): string | undefined {
  return value ? value : undefined;
}

function entityId(value: string | null | undefined): string | undefined {
  return isEntityId(value) ? value : undefined;
}

function mapUser(tweet: EmbedTweet): UserSighting | undefined {
  const user = tweet.user;
  if (!user || !isEntityId(user.id_str)) {
    return undefined;
  }
  // Asked without a login, so its users carry no follow state.
  const fields: UserFields = carried({
    screenName: nonEmpty(user.screen_name),
    name: nonEmpty(user.name),
    avatarUrl: nonEmpty(user.profile_image_url_https),
    verified: user.is_blue_verified ?? user.verified ?? undefined,
  });
  return { id: user.id_str, fields };
}

function mapCard(tweet: EmbedTweet): TweetFields["card"] {
  const name = nonEmpty(tweet.card?.name);
  if (!tweet.card || !name) {
    return undefined;
  }
  const bindings = tweet.card.binding_values ?? {};
  return cardFromBindings(name, nonEmpty(tweet.card.url), (key) => {
    const value = Object.hasOwn(bindings, key) ? bindings[key] : undefined;
    if (!value) {
      return undefined;
    }
    const text = nonEmpty(value.string_value);
    const imageUrl = nonEmpty(value.image_value?.url);
    return {
      ...(text === undefined ? {} : { text }),
      ...(imageUrl === undefined ? {} : { imageUrl }),
    };
  });
}

/**
 * One tweet of an answer. The quoted tweet's id comes only from an inline `quoted_tweet`: an
 * answer that leaves it out names no quote target.
 */
function mapTweet(tweet: EmbedTweet): TweetSighting | undefined {
  if (!isEntityId(tweet.id_str) || typeof tweet.text !== "string") {
    return undefined;
  }
  const links = (tweet.entities?.urls ?? []).flatMap((entity) => {
    const link = mapLink(entity);
    return link ? [link] : [];
  });
  const media = (tweet.mediaDetails ?? []).flatMap((entity) => {
    const mapped = mapMedia(entity);
    return mapped ? [mapped] : [];
  });
  const mediaShortUrls = [...(tweet.entities?.media ?? []), ...(tweet.mediaDetails ?? [])].flatMap(
    (entity) => (entity.url ? [entity.url] : []),
  );
  const longPost = tweet.note_tweet !== null && tweet.note_tweet !== undefined;
  const createdAt = tweet.created_at ? Date.parse(tweet.created_at) : Number.NaN;
  const articleTitle = nonEmpty(tweet.article?.title);
  const fields: TweetFields = carried({
    authorId: entityId(tweet.user?.id_str),
    createdAt: Number.isNaN(createdAt) ? undefined : new Date(createdAt).toISOString(),
    body: {
      text: readableText(tweet.text, links, mediaShortUrls),
      links,
      isNote: longPost,
      truncated: longPost,
    },
    lang: nonEmpty(tweet.lang),
    inReplyToId: entityId(tweet.in_reply_to_status_id_str),
    inReplyToUserId: entityId(tweet.in_reply_to_user_id_str),
    quotedId: entityId(tweet.quoted_tweet?.id_str),
    media: media.map((item) => item.record),
    card: mapCard(tweet),
    articleTitle,
    articlePreview: articleTitle ? nonEmpty(tweet.article?.preview_text) : undefined,
    articleCoverUrl: articleTitle
      ? nonEmpty(tweet.article?.cover_media?.media_info?.original_img_url)
      : undefined,
    likes: tweet.favorite_count ?? undefined,
    reposts: tweet.retweet_count ?? undefined,
    replies: tweet.reply_count ?? tweet.conversation_count ?? undefined,
    videoViews: tweet.video?.viewCount ?? undefined,
  });
  return { id: tweet.id_str, fields, renditions: media.flatMap((item) => item.renditions) };
}

/** What one answer says: an outcome for the asked tweet, and what it shows. */
export interface EmbedAnswer {
  /** Undefined for a refusal, a server error, or a body in neither shape: nothing is settled. */
  outcome: EmbedOutcome | undefined;
  sightings: Sightings;
}

const NOTHING: EmbedAnswer = {
  outcome: undefined,
  sightings: { tweets: [], users: [], tombstones: [] },
};

function parseBody(body: string): unknown {
  try {
    // The endpoint can send a byte-order mark, which `JSON.parse` rejects.
    return JSON.parse(body.startsWith("\uFEFF") ? body.slice(1) : body);
  } catch {
    return undefined;
  }
}

/**
 * What an answer with this HTTP status and body says about `askedId`. A tweet answer counts only
 * when it is the tweet asked for.
 */
export function readEmbedAnswer(status: number, body: string, askedId: string): EmbedAnswer {
  if (status === 404) {
    return {
      outcome: EmbedOutcome.NotFound,
      sightings: {
        tweets: [],
        users: [],
        tombstones: [{ tweetId: askedId, kind: TombstoneKind.NotFound }],
      },
    };
  }
  const decoded = status === 200 ? validate(EmbedTweetSchema, parseBody(body)) : undefined;
  if (!decoded?.success) {
    return NOTHING;
  }
  const answer = decoded.data;
  if (answer.__typename === TombstoneKind.Tombstone) {
    const reason = nonEmpty(answer.tombstone?.text?.text);
    const tombstone: TombstoneSighting = {
      tweetId: askedId,
      kind: TombstoneKind.Tombstone,
      ...(reason === undefined ? {} : { reason }),
    };
    return {
      outcome: EmbedOutcome.Tombstone,
      sightings: { tweets: [], users: [], tombstones: [tombstone] },
    };
  }
  if (answer.__typename !== "Tweet" || answer.id_str !== askedId || !mapTweet(answer)) {
    return NOTHING;
  }
  const shown = [answer, answer.parent, answer.quoted_tweet, answer.parent?.quoted_tweet].flatMap(
    (tweet) => (tweet ? [tweet] : []),
  );
  return {
    outcome: EmbedOutcome.Tweet,
    sightings: {
      tweets: shown.flatMap((tweet) => {
        const sighting = mapTweet(tweet);
        return sighting ? [sighting] : [];
      }),
      users: shown.flatMap((tweet) => {
        const user = mapTweet(tweet) ? mapUser(tweet) : undefined;
        return user ? [user] : [];
      }),
      tombstones: [],
    },
  };
}
