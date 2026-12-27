import type {
  GraphqlMediaEntity,
  GraphqlTweetResult,
  GraphqlUserResult,
} from "../graphql-schemas.js";
import { unwrapUserResult } from "../timeline-instructions.js";
import { unwrapTweetResult } from "../tweet-mapping.js";
import {
  extractCard,
  extractLinks,
  quotedResult,
  quotedTweetId,
  repostedResult,
  repostedTweetId,
} from "../tweet-references.js";
import type { RestUser } from "../users-schemas.js";
import {
  isEntityId,
  type MediaRecord,
  readableText,
  type Sightings,
  type TombstoneSighting,
  TombstoneKind,
  type TweetFields,
  type TweetSighting,
  type UserFields,
  type UserSighting,
  type VideoRendition,
} from "./records.js";

/**
 * Reads the web API's tweet and user results into sightings: the fields one response carries of
 * each tweet and user it shows, the tweets nested in a tweet included.
 */

/** A copy of `fields` without the keys whose value is undefined. */
export function carried<T extends object>(fields: { [K in keyof T]: T[K] | undefined }): T {
  // Dropping undefined values leaves exactly the optional-keyed shape `T` describes.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)) as T;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value ? value : undefined;
}

function entityId(value: string | null | undefined): string | undefined {
  return isEntityId(value) ? value : undefined;
}

/** A count Twitter sends as a number or as a string of digits. */
function count(value: number | string | null | undefined): number | undefined {
  if (typeof value === "number") {
    return value;
  }
  return typeof value === "string" && /^\d+$/.test(value) ? Number(value) : undefined;
}

/** Twitter writes an mp4 rendition's frame size into its path: `…/vid/avc1/720x1280/….mp4`. */
const RENDITION_SIZE = /\/(\d+)x(\d+)\//;

function renditionSize(url: string): { width?: number; height?: number } {
  const size = RENDITION_SIZE.exec(url);
  return size ? { width: Number(size[1]), height: Number(size[2]) } : {};
}

type MediaVariant = NonNullable<NonNullable<GraphqlMediaEntity["video_info"]>["variants"]>[number];

/** One listed rendition of the media whose poster is `imageUrl`. */
function mapRendition(imageUrl: string, variant: MediaVariant): VideoRendition | undefined {
  const url = nonEmpty(variant.url);
  if (!url) {
    return undefined;
  }
  return {
    imageUrl,
    url,
    ...carried<Pick<VideoRendition, "contentType" | "bitrate">>({
      contentType: nonEmpty(variant.content_type),
      bitrate: variant.bitrate ?? undefined,
    }),
    ...renditionSize(url),
  };
}

/** One media entity, in the shape the web API and the embed endpoint share. */
export function mapMedia(
  media: GraphqlMediaEntity,
): { record: MediaRecord; renditions: VideoRendition[] } | undefined {
  const imageUrl = nonEmpty(media.media_url_https);
  if (!media.type || !imageUrl) {
    return undefined;
  }
  const renditions = (media.video_info?.variants ?? []).flatMap((variant) => {
    const rendition = mapRendition(imageUrl, variant);
    return rendition ? [rendition] : [];
  });
  const best = renditions
    .filter((rendition) => rendition.contentType === "video/mp4")
    .toSorted((a, b) => (b.bitrate ?? 0) - (a.bitrate ?? 0))[0];
  return {
    record: {
      kind: media.type,
      imageUrl,
      ...carried<Omit<MediaRecord, "kind" | "imageUrl">>({
        alt: nonEmpty(media.ext_alt_text),
        width: media.original_info?.width ?? undefined,
        height: media.original_info?.height ?? undefined,
        videoUrl: best?.url,
        durationMs: media.video_info?.duration_millis ?? undefined,
      }),
    },
    renditions,
  };
}

/** The tweet's media entities: the extended list when Twitter sent one, else the plain one. */
function mediaEntitiesOf(result: GraphqlTweetResult): GraphqlMediaEntity[] {
  const extended = result.legacy?.extended_entities?.media ?? [];
  return extended.length > 0 ? extended : (result.legacy?.entities?.media ?? []);
}

function articleFields(
  result: GraphqlTweetResult,
): Pick<TweetFields, "articleTitle" | "articlePreview" | "articleCoverUrl" | "articleBody"> {
  const article = result.article?.article_results?.result;
  const articleTitle = nonEmpty(article?.title);
  if (!article || !articleTitle) {
    return {};
  }
  return carried({
    articleTitle,
    articlePreview: nonEmpty(article.preview_text),
    articleCoverUrl: nonEmpty(article.cover_media?.media_info?.original_img_url),
    articleBody: nonEmpty(article.plain_text),
  });
}

/** The user a web API result shows, when it carries an id and a profile. */
export function mapUserResult(
  result: GraphqlUserResult | null | undefined,
): UserSighting | undefined {
  const user = unwrapUserResult(result);
  if (!user || !isEntityId(user.rest_id) || (!user.legacy && !user.core)) {
    return undefined;
  }
  const fields: UserFields = carried({
    screenName: nonEmpty(user.core?.screen_name) ?? nonEmpty(user.legacy?.screen_name),
    name: nonEmpty(user.core?.name) ?? nonEmpty(user.legacy?.name),
    // An empty bio is a bio: a user who cleared theirs must not keep the old one.
    description: user.legacy?.description ?? user.profile_bio?.description ?? undefined,
    avatarUrl: nonEmpty(user.avatar?.image_url) ?? nonEmpty(user.legacy?.profile_image_url_https),
    verified: user.is_blue_verified ?? user.legacy?.verified ?? undefined,
    following: user.relationship_perspectives?.following ?? user.legacy?.following ?? undefined,
    followedBy:
      user.relationship_perspectives?.followed_by ?? user.legacy?.followed_by ?? undefined,
    followers: user.legacy?.followers_count ?? undefined,
  });
  return { id: user.rest_id, fields };
}

/** A user of the v1.1 follow lists. Its numeric `id` is not read: it rounds past 2^53. */
export function mapRestUser(user: RestUser): UserSighting | undefined {
  if (!isEntityId(user.id_str)) {
    return undefined;
  }
  const fields: UserFields = carried({
    screenName: nonEmpty(user.screen_name),
    name: nonEmpty(user.name),
    description: user.description ?? undefined,
    avatarUrl: nonEmpty(user.profile_image_url_https),
    verified: user.verified ?? undefined,
    following: user.following ?? undefined,
    followedBy: user.followed_by ?? undefined,
    followers: user.followers_count ?? undefined,
  });
  return { id: user.id_str, fields };
}

/** What a result says in place of a tweet it withholds; undefined for anything else. */
export function tombstoneOf(
  result: GraphqlTweetResult | null | undefined,
): Omit<TombstoneSighting, "tweetId"> | undefined {
  if (result?.__typename === TombstoneKind.Tombstone) {
    return {
      kind: TombstoneKind.Tombstone,
      ...carried<Pick<TombstoneSighting, "reason">>({
        reason: nonEmpty(result.tombstone?.text?.text),
      }),
    };
  }
  if (result?.__typename === TombstoneKind.Unavailable) {
    return {
      kind: TombstoneKind.Unavailable,
      ...carried<Pick<TombstoneSighting, "reason">>({ reason: nonEmpty(result.reason) }),
    };
  }
  return undefined;
}

function mapTweet(tweet: GraphqlTweetResult, id: string): TweetSighting {
  const legacy = tweet.legacy;
  const noteText = nonEmpty(tweet.note_tweet?.note_tweet_results?.result?.text);
  const links = extractLinks(tweet);
  const media = mediaEntitiesOf(tweet).flatMap((entity) => {
    const mapped = mapMedia(entity);
    return mapped ? [mapped] : [];
  });
  const mediaShortUrls = (legacy?.entities?.media ?? []).flatMap((entity) =>
    entity.url ? [entity.url] : [],
  );
  const createdAt = legacy?.created_at ? Date.parse(legacy.created_at) : Number.NaN;
  const fields: TweetFields = carried({
    authorId: entityId(legacy?.user_id_str) ?? entityId(tweet.core?.user_results?.result?.rest_id),
    createdAt: Number.isNaN(createdAt) ? undefined : new Date(createdAt).toISOString(),
    body: {
      text: readableText(noteText ?? legacy?.full_text ?? "", links, mediaShortUrls),
      links,
      isNote: noteText !== undefined,
      truncated: false,
    },
    lang: nonEmpty(legacy?.lang),
    conversationId: entityId(legacy?.conversation_id_str),
    inReplyToId: entityId(legacy?.in_reply_to_status_id_str),
    inReplyToUserId: entityId(legacy?.in_reply_to_user_id_str),
    quotedId: entityId(quotedTweetId(tweet)),
    retweetedId: entityId(repostedTweetId(tweet)),
    media: media.map((item) => item.record),
    card: extractCard(tweet),
    ...articleFields(tweet),
    likes: legacy?.favorite_count ?? undefined,
    reposts: legacy?.retweet_count ?? undefined,
    replies: legacy?.reply_count ?? undefined,
    quotes: legacy?.quote_count ?? undefined,
    bookmarks: legacy?.bookmark_count ?? undefined,
    views: count(tweet.views?.count),
  });
  return { id, fields, renditions: media.flatMap((item) => item.renditions) };
}

const NO_SIGHTINGS: Sightings = { tweets: [], users: [], tombstones: [] };

function joinSightings(parts: readonly Sightings[]): Sightings {
  return {
    tweets: parts.flatMap((part) => part.tweets),
    users: parts.flatMap((part) => part.users),
    tombstones: parts.flatMap((part) => part.tombstones),
  };
}

/**
 * Everything one tweet result shows: the tweet, its author, the tweets it quotes and reposts with
 * theirs in turn, and a tombstone for a quoted tweet Twitter withheld. A result counts as a tweet when,
 * out of its visibility wrapper, it carries an id and a `legacy` body; the inner tweet of a
 * wrapper has no `__typename`, so the type name is not asked for.
 */
export function sightingsInTweetResult(result: GraphqlTweetResult | null | undefined): Sightings {
  const tweet = unwrapTweetResult(result);
  if (!tweet || !isEntityId(tweet.rest_id) || !tweet.legacy) {
    return NO_SIGHTINGS;
  }
  const sighting = mapTweet(tweet, tweet.rest_id);
  const author = mapUserResult(tweet.core?.user_results?.result);
  const quoted = quotedResult(tweet);
  const quotedTombstone = tombstoneOf(quoted);
  const quotedId = sighting.fields.quotedId;
  return joinSightings([
    {
      tweets: [sighting],
      users: author ? [author] : [],
      tombstones: quotedTombstone && quotedId ? [{ tweetId: quotedId, ...quotedTombstone }] : [],
    },
    sightingsInTweetResult(quoted),
    sightingsInTweetResult(repostedResult(tweet)),
  ]);
}
