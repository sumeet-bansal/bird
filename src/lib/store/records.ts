import type { GraphqlMediaEntity } from "../graphql-schemas.js";
import type { TweetCard, TweetLink } from "../tweet-references.js";

/**
 * What one archived response shows, in the terms the index stores: sightings of tweets and users
 * with the fields that response carries, and tombstones for tweets Twitter withheld. A field a
 * response does not carry is absent from the sighting, never null or a default, because the index
 * takes each field from the newest response that carries it.
 */

/** Which of Twitter's interfaces a row's content came from. */
export enum Route {
  /** The web API, asked with the account's session. */
  LoggedIn = "logged-in",
  /** The embed endpoint, asked without a login. Its tweets are partial: see `TweetBody`. */
  Embed = "embed",
}

/** How Twitter said a tweet is withheld. */
export enum TombstoneKind {
  /** A tombstone in place of the tweet, with display text saying why. */
  Tombstone = "TweetTombstone",
  /** An unavailable result in place of the tweet, with a short label. */
  Unavailable = "TweetUnavailable",
  /** The tweet's own conversation came back with its slot empty. */
  Missing = "Missing",
  /** The embed endpoint answered that there is no such tweet. */
  NotFound = "NotFound",
}

export interface MediaRecord {
  kind: NonNullable<GraphqlMediaEntity["type"]>;
  /** The photo, or the poster frame of a video or GIF. */
  imageUrl: string;
  alt?: string;
  width?: number;
  height?: number;
  /** The mp4 rendition with the highest bitrate. */
  videoUrl?: string;
  durationMs?: number;
}

/** One rendition of a video or GIF, as Twitter listed it. */
export interface VideoRendition {
  /** The `imageUrl` of the media it belongs to. */
  imageUrl: string;
  url: string;
  contentType?: string;
  bitrate?: number;
  /** The frame size, which Twitter writes into an mp4 rendition's URL. */
  width?: number;
  height?: number;
}

/** A tweet's text as a reader shows it, with the links it expands. */
interface TweetBody {
  /** Short links expanded, and the short links of the tweet's own media removed. */
  text: string;
  links: TweetLink[];
  /** The tweet is a long post. */
  isNote: boolean;
  /** `text` is a long post's first 280 characters; the response carried no more. */
  truncated: boolean;
}

export interface TweetFields {
  authorId?: string;
  /** When the tweet was posted, ISO 8601, as the response states it. */
  createdAt?: string;
  body?: TweetBody;
  lang?: string;
  conversationId?: string;
  inReplyToId?: string;
  inReplyToUserId?: string;
  quotedId?: string;
  retweetedId?: string;
  media?: MediaRecord[];
  card?: TweetCard;
  articleTitle?: string;
  articlePreview?: string;
  articleCoverUrl?: string;
  /** The article's whole text, which Twitter sends with the tweet's own conversation only. */
  articleBody?: string;
  likes?: number;
  reposts?: number;
  replies?: number;
  quotes?: number;
  bookmarks?: number;
  views?: number;
  /** Plays of the tweet's video, which the embed endpoint reports in place of views. */
  videoViews?: number;
}

export interface UserFields {
  screenName?: string;
  name?: string;
  description?: string;
  avatarUrl?: string;
  verified?: boolean;
  /** The account follows them, as that response's viewer flags say. */
  following?: boolean;
  /** They follow the account. */
  followedBy?: boolean;
  followers?: number;
}

export interface TweetSighting {
  id: string;
  fields: TweetFields;
  renditions: VideoRendition[];
}

export interface UserSighting {
  id: string;
  fields: UserFields;
}

export interface TombstoneSighting {
  tweetId: string;
  kind: TombstoneKind;
  /** Twitter's stated reason: a tombstone's display text, or an unavailable result's label. */
  reason?: string;
}

/** The tweets, users and tombstones found in one place of a response. */
export interface Sightings {
  tweets: TweetSighting[];
  users: UserSighting[];
  tombstones: TombstoneSighting[];
}

/** The largest id the index holds: a tweet id is also its search row's signed 64-bit rowid. */
const LARGEST_ID = 9223372036854775807n;

/** A tweet or user id as it may go into the index: digits, within a signed 64-bit integer. */
export function isEntityId(value: string | null | undefined): value is string {
  return typeof value === "string" && /^\d{1,19}$/.test(value) && BigInt(value) <= LARGEST_ID;
}

const TWITTER_EPOCH_MS = 1288834974657n;
/** Ids below this were assigned in sequence, before ids began to encode their time. */
const FIRST_TIMED_ID = 30000000000n;

/**
 * When a tweet was posted, in Unix milliseconds. An id encodes it to the millisecond; an id from
 * before that scheme takes the time a response stated, and reads as the scheme's first moment
 * when none did.
 */
export function tweetPublishedAt(id: string, createdAt: string | undefined): number {
  const value = BigInt(id);
  const stated = createdAt === undefined ? Number.NaN : Date.parse(createdAt);
  return value >= FIRST_TIMED_ID || Number.isNaN(stated)
    ? Number((value >> 22n) + TWITTER_EPOCH_MS)
    : stated;
}

/** A tweet's text with each short link expanded and the short links of its own media removed. */
export function readableText(
  raw: string,
  links: readonly TweetLink[],
  mediaShortUrls: readonly string[],
): string {
  // A replacer function, so a `$&` in a URL is not read as a pattern.
  const expanded = links.reduce(
    (text, link) => text.replaceAll(link.url, () => link.expandedUrl),
    raw,
  );
  return mediaShortUrls.reduce((text, url) => text.replaceAll(url, ""), expanded).trim();
}
