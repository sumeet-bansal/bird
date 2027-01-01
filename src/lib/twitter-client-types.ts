import type { TwitterCookies } from "./cookies.js";
import type { GraphqlTweetResult } from "./graphql-schemas.js";
import type { RequestGate } from "./request-gate.js";
import type { TweetReadFailure } from "./tweet-read-failure.js";

export type { GraphqlMediaEntity, GraphqlTweetResult } from "./graphql-schemas.js";

export type TweetResult =
  | {
      success: true;
      tweetId: string;
    }
  | {
      success: false;
      error: string;
    };

export type BookmarkMutationResult =
  | {
      success: true;
    }
  | {
      success: false;
      error: string;
    };

export type FollowMutationResult =
  | {
      success: true;
      userId?: string;
      username?: string;
    }
  | {
      success: false;
      error: string;
    };

export interface UploadMediaResult {
  success: boolean;
  mediaId?: string;
  error?: string;
}

// Parsed media item for output
export interface TweetMedia {
  type: "photo" | "video" | "animated_gif";
  url: string;
  previewUrl?: string;
  width?: number;
  height?: number;
  // For video/animated_gif: best quality video URL
  videoUrl?: string;
  durationMs?: number;
}

export interface TweetData {
  id: string;
  text: string;
  author: {
    username: string;
    name: string;
  };
  authorId?: string;
  createdAt?: string;
  replyCount?: number;
  retweetCount?: number;
  likeCount?: number;
  conversationId?: string;
  inReplyToStatusId?: string;
  // Twitter's detected language: a BCP 47 code such as "en", or "und", "zxx" or "qme" for none.
  lang?: string;
  // Whether Twitter offers the signed-in account a Translate button; false in its own language.
  isTranslatable?: boolean;
  // When the signed-in account bookmarked it (ISO 8601); only the bookmarks timelines set it,
  // and never on quoted, parent or thread-context tweets.
  bookmarkedAt?: string;
  // When the timelines job finished the read that showed it (ISO 8601), and its place in that read,
  // from 1 with ads left out; only `home --synced` sets them, never on quoted tweets.
  readAt?: string;
  position?: number;
  // Optional quoted tweet; depth controlled by quoteDepth (default: 1).
  quotedTweet?: TweetData;
  // Media attachments (photos, videos, GIFs)
  media?: TweetMedia[];
  // Article metadata (for Twitter Articles / long-form posts)
  article?: {
    title: string;
    previewText?: string;
  };
  // Raw GraphQL tweet result (only when includeRaw is enabled)
  _raw?: GraphqlTweetResult;
}

export interface TweetWithMeta extends TweetData {
  isThread: boolean;
  threadPosition: "root" | "middle" | "end" | "standalone";
  hasSelfReplies: boolean;
  threadRootId: string | null;
}

export interface GetTweetResult {
  success: boolean;
  tweet?: TweetData;
  error?: string;
  /** Why the read failed, for machine consumers; set on every failure of `getTweet`. */
  failure?: TweetReadFailure;
}

/** What `getTweets` read: each id asked for is in one list or the other. */
export interface ReadManyResult {
  tweets: TweetData[];
  failures: Array<{ id: string } & TweetReadFailure>;
}

export type SearchResult =
  | {
      success: true;
      tweets: TweetData[];
      /** Cursor for fetching the next page of results */
      nextCursor?: string;
    }
  | {
      success: false;
      error: string;
      tweets?: TweetData[];
      /** Cursor for fetching the next page of results */
      nextCursor?: string;
    };

export interface CurrentUserResult {
  success: boolean;
  user?: {
    id: string;
    username: string;
    name: string;
  };
  error?: string;
}

export interface TwitterUser {
  id: string;
  username: string;
  name: string;
  description?: string;
  followersCount?: number;
  followingCount?: number;
  tweetsCount?: number;
  location?: string;
  websiteUrl?: string;
  isBlueVerified?: boolean;
  profileImageUrl?: string;
  createdAt?: string;
}

export interface UserProfileResult {
  success: boolean;
  user?: TwitterUser;
  error?: string;
}

export interface FollowingResult {
  success: boolean;
  users?: TwitterUser[];
  error?: string;
  /** Cursor for fetching the next page of results */
  nextCursor?: string;
}

export interface AboutAccountProfile {
  accountBasedIn?: string;
  source?: string;
  createdCountryAccurate?: boolean;
  locationAccurate?: boolean;
  learnMoreUrl?: string;
}

export interface AboutAccountResult {
  success: boolean;
  aboutProfile?: AboutAccountProfile;
  error?: string;
}

export interface TwitterClientOptions {
  cookies: TwitterCookies;
  userAgent?: string;
  timeoutMs?: number;
  // Max depth for quoted tweets (0 disables). Defaults to 1.
  quoteDepth?: number;
  /**
   * Refresh a stale query-ID cache on the first read (default true). `capture-page` turns it off:
   * its reads resolve IDs before the pause gate, which must stay the first thing a run does.
   */
  autoRefreshQueryIds?: boolean;
  /** What every request passes through; the halt-obeying, archiving gate when omitted. */
  gate?: RequestGate;
  /** What sends a request; the global `fetch` when omitted. */
  fetch?: typeof fetch;
}

export interface TwitterList {
  id: string;
  name: string;
  description?: string;
  memberCount?: number;
  subscriberCount?: number;
  isPrivate?: boolean;
  /** Passed through as X sends it: an epoch-millisecond number per twitter-openapi. */
  createdAt?: string | number;
  owner?: {
    id: string;
    username: string;
    name: string;
  };
}

export interface ListsResult {
  success: boolean;
  lists?: TwitterList[];
  error?: string;
}

export interface DmParticipant {
  id: string;
  username?: string;
  name?: string;
}

export interface DmConversationSummary {
  id: string;
  type?: string; // ONE_TO_ONE | GROUP_DM
  participants: DmParticipant[];
  lastMessageText?: string;
  lastMessageAt?: string; // ISO string from epoch-ms entry time
  unread?: boolean;
}

export interface DmMessage {
  id: string;
  conversationId: string;
  senderId: string;
  senderUsername?: string;
  text: string;
  createdAt?: string; // ISO from epoch-ms
  mediaUrls?: string[];
}

export interface DmInboxResult {
  success: boolean;
  conversations?: DmConversationSummary[];
  error?: string;
}

export interface DmConversationResult {
  success: boolean;
  messages?: DmMessage[];
  status?: string;
  minEntryId?: string;
  maxEntryId?: string;
  error?: string;
}
