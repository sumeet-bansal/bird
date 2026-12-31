import { uniqBy } from "es-toolkit";
import { type ShapeSchema, summarizeIssues, validate } from "./decode.js";
import {
  type GraphqlTweetResult,
  type GraphqlUserResult,
  type TimelineEntry,
  type TimelineInstruction,
  type TimelineModuleItem,
  TimelineEntrySchema,
  TimelineModuleItemSchema,
} from "./graphql-schemas.js";
import { mapTweetResult, unwrapTweetResult } from "./tweet-mapping.js";
import type { TweetData, TwitterUser } from "./twitter-client-types.js";

/**
 * A decoder for one kind of list item. It decodes a list's items one by one, so a malformed item
 * costs only itself: it is skipped with one stderr warning that names its issue paths, never its
 * values. Results are kept per array, so a page is decoded (and warned about) once however many
 * parsers read it.
 */
function itemDecoder<T>(schema: ShapeSchema<T>, label: string): (items: unknown[]) => T[] {
  const decodedByList = new WeakMap<unknown[], T[]>();
  return (items) => {
    const cached = decodedByList.get(items);
    if (cached) {
      return cached;
    }
    const decoded = items.flatMap((item) => {
      const result = validate(schema, item);
      if (result.success) {
        return [result.data];
      }
      console.error(`bird: skipped a malformed ${label} (${summarizeIssues(result.error)})`);
      return [];
    });
    decodedByList.set(items, decoded);
    return decoded;
  };
}

const decodeEntries = itemDecoder<TimelineEntry>(TimelineEntrySchema, "timeline entry");
const decodeModuleItems = itemDecoder<TimelineModuleItem>(
  TimelineModuleItemSchema,
  "timeline module item",
);

/** Every well-formed entry in each instruction's `entries`, in order; the singular `entry` is not read. */
function decodedEntriesOf(instructions: TimelineInstruction[] | null | undefined): TimelineEntry[] {
  return (instructions ?? []).flatMap((instruction) => decodeEntries(instruction.entries ?? []));
}

/** Whether an entry is a paid ad; nothing downstream can tell one from a tweet once parsed. */
function isPromoted(entry: TimelineEntry): boolean {
  return entry.entryId?.startsWith("promoted-") ?? false;
}

export function findTweetInInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  tweetId: string,
): GraphqlTweetResult | undefined {
  for (const entry of decodedEntriesOf(instructions)) {
    const result = entry.content?.itemContent?.tweet_results?.result;
    if (result?.rest_id === tweetId) {
      return result;
    }
  }
  return undefined;
}

/**
 * The focal tweet in a TweetDetail timeline: the entry whose result carries the tweet's
 * `rest_id`, else its `tweet-<id>` slot, which is how a tombstone (no `rest_id`) arrives. A slot
 * result naming another tweet is dropped. A tweet whose author limits replies comes out of its
 * wrapper. `emptySlot` is true only when the slot holds an explicit
 * `tweet_results` object with no result, Twitter's answer for a deleted or never-existing tweet.
 */
export function findFocalTweet(
  instructions: TimelineInstruction[] | null | undefined,
  tweetId: string,
): { emptySlot: boolean; result: GraphqlTweetResult | undefined } {
  const entries = decodedEntriesOf(instructions);
  const byRestId = entries
    .map((entry) => unwrapTweetResult(entry.content?.itemContent?.tweet_results?.result))
    .find((result) => result?.rest_id === tweetId);
  if (byRestId) {
    return { emptySlot: false, result: byRestId };
  }
  const slot = entries.find((entry) => entry.entryId === `tweet-${tweetId}`);
  const tweetResults = slot?.content?.itemContent?.tweet_results;
  const result = unwrapTweetResult(tweetResults?.result);
  return {
    // Only `tweet_results: {}` is the verdict; any other shape without a result is unknown.
    emptySlot:
      tweetResults !== null && tweetResults !== undefined && Object.keys(tweetResults).length === 0,
    result: result?.rest_id && result.rest_id !== tweetId ? undefined : result,
  };
}

/** The tweets an entry holds, each out of the wrapper around one whose author limits replies. */
function collectTweetResultsFromEntry(entry: TimelineEntry): GraphqlTweetResult[] {
  const content = entry.content;
  return [
    content?.itemContent?.tweet_results?.result,
    content?.item?.itemContent?.tweet_results?.result,
    ...(content?.items ?? []).flatMap((item) => [
      item.item?.itemContent?.tweet_results?.result,
      item.itemContent?.tweet_results?.result,
      item.content?.itemContent?.tweet_results?.result,
    ]),
  ]
    .map(unwrapTweetResult)
    .filter((result): result is GraphqlTweetResult => Boolean(result?.rest_id));
}

/** A place a timeline holds one tweet: an entry of its own, or one item of a module. */
export type TimelineTweetSlot = {
  /** The `entryId` of the entry or module item, such as `tweet-<id>`. */
  entryId: string | undefined;
  /** What the slot holds: a tweet, a visibility wrapper, a tombstone, or nothing. */
  result: GraphqlTweetResult | undefined;
};

function slotOf(
  entryId: string | null | undefined,
  content: NonNullable<TimelineEntry["content"]>["itemContent"],
): TimelineTweetSlot[] {
  const tweetResults = content?.tweet_results;
  return tweetResults
    ? [{ entryId: entryId ?? undefined, result: tweetResults.result ?? undefined }]
    : [];
}

function slotsOfModuleItem(item: TimelineModuleItem): TimelineTweetSlot[] {
  return slotOf(
    item.entryId,
    item.item?.itemContent ?? item.itemContent ?? item.content?.itemContent,
  );
}

/**
 * Every tweet slot of a timeline, in order, the empty and withheld ones included: each entry's
 * own tweet, each item of a module, the entry of a replace or pin instruction, and the items a
 * `TimelineAddToModule` instruction adds. Nothing is filtered or mapped.
 */
export function tweetSlotsFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
): TimelineTweetSlot[] {
  return (instructions ?? []).flatMap((instruction) => {
    const entries = [
      ...decodeEntries(instruction.entries ?? []),
      ...(instruction.entry === null || instruction.entry === undefined
        ? []
        : decodeEntries([instruction.entry])),
    ];
    return [
      ...entries.flatMap((entry) => [
        ...slotOf(entry.entryId, entry.content?.itemContent ?? entry.content?.item?.itemContent),
        ...(entry.content?.items ?? []).flatMap(slotsOfModuleItem),
      ]),
      ...decodeModuleItems(instruction.moduleItems ?? []).flatMap(slotsOfModuleItem),
    ];
  });
}

const SLOT_TWEET_ID = /(?:^|-)tweet-(\d+)$/;

/** The tweet in a slot, from the slot's own name, which a withheld tweet has too. */
function tweetIdOfSlot(slot: TimelineTweetSlot): string[] {
  const id = SLOT_TWEET_ID.exec(slot.entryId ?? "")?.[1] ?? slot.result?.rest_id;
  return id ? [id] : [];
}

/**
 * The tweet each top-level entry of a home page stands for, in order: a tweet's own, and for a
 * conversation its last one, which is the tweet that put it on the page. Ads and entries that show
 * no tweet are left out.
 */
export function topLevelTweetIds(instructions: TimelineInstruction[] | null | undefined): string[] {
  return decodedEntriesOf(instructions)
    .filter((entry) => !isPromoted(entry))
    .flatMap((entry) => {
      const items = entry.content?.items;
      return items
        ? items.flatMap(slotsOfModuleItem).flatMap(tweetIdOfSlot).slice(-1)
        : slotOf(
            entry.entryId,
            entry.content?.itemContent ?? entry.content?.item?.itemContent,
          ).flatMap(tweetIdOfSlot);
    });
}

export interface ParseTweetsOptions {
  quoteDepth: number;
  includeRaw?: boolean;
  /** Bookmarks timelines only: stamp each entry's own tweet with the save time in its `sortIndex`. */
  includeBookmarkedAt?: boolean;
}

const NUMERIC_SORT_INDEX = /^\d+$/;

/**
 * A Bookmarks timeline entry's `sortIndex` carries the save time in its high bits:
 * `sortIndex >> 20` is Unix epoch milliseconds. It is not a snowflake (`>> 22` lands years
 * early), and Likes entries don't encode a time this way.
 */
export function decodeBookmarkSortIndex(sortIndex: string | null | undefined): string | undefined {
  if (!sortIndex || !NUMERIC_SORT_INDEX.test(sortIndex)) {
    return undefined;
  }
  const date = new Date(Number(BigInt(sortIndex) >> 20n));
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/**
 * Gives every copy of a tweet the save time any copy carries, the first one found. A bookmark can
 * reappear undated as another bookmark's thread or parent context; deduping must not drop the
 * dated copy's time.
 */
export function carryBookmarkedAt<T extends TweetData>(tweets: T[]): T[] {
  const savedAt = new Map(
    tweets
      .toReversed()
      .flatMap((tweet) => (tweet.bookmarkedAt ? [[tweet.id, tweet.bookmarkedAt] as const] : [])),
  );
  return tweets.map((tweet) => {
    const bookmarkedAt = savedAt.get(tweet.id);
    return bookmarkedAt && tweet.bookmarkedAt !== bookmarkedAt ? { ...tweet, bookmarkedAt } : tweet;
  });
}

export function parseTweetsFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  quoteDepthOrOptions: number | ParseTweetsOptions,
): TweetData[] {
  const options: ParseTweetsOptions =
    typeof quoteDepthOrOptions === "number"
      ? { quoteDepth: quoteDepthOrOptions }
      : quoteDepthOrOptions;
  const { quoteDepth, includeRaw = false, includeBookmarkedAt = false } = options;

  const tweets = decodedEntriesOf(instructions)
    .filter((entry) => !isPromoted(entry))
    .flatMap((entry) => {
      const bookmarkedAt = includeBookmarkedAt
        ? decodeBookmarkSortIndex(entry.sortIndex)
        : undefined;
      // The save time belongs to the entry's own tweet, never to tweets nested in a module.
      const ownResult = unwrapTweetResult(
        entry.content?.itemContent?.tweet_results?.result ??
          entry.content?.item?.itemContent?.tweet_results?.result,
      );
      return collectTweetResultsFromEntry(entry).flatMap((result) => {
        const mapped = mapTweetResult(result, { quoteDepth, includeRaw });
        if (!mapped) {
          return [];
        }
        return [bookmarkedAt && result === ownResult ? { ...mapped, bookmarkedAt } : mapped];
      });
    });
  return uniqBy(carryBookmarkedAt(tweets), (tweet) => tweet.id);
}

export function extractCursorFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  cursorType = "Bottom",
): string | undefined {
  for (const entry of decodedEntriesOf(instructions)) {
    const content = entry.content;
    if (content?.cursorType === cursorType && content.value) {
      return content.value;
    }
  }
  return undefined;
}

/** The user a result holds, out of the wrapper Twitter puts around one it shows with limits. */
export function unwrapUserResult(
  result: GraphqlUserResult | null | undefined,
): GraphqlUserResult | undefined {
  if (!result) {
    return undefined;
  }
  return result.__typename === "UserWithVisibilityResults" && result.user ? result.user : result;
}

/** The user of every user entry of a timeline (a Following or Followers page), in order. */
export function userResultsFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
): GraphqlUserResult[] {
  return decodedEntriesOf(instructions).flatMap((entry) => {
    const result = unwrapUserResult(entry.content?.itemContent?.user_results?.result);
    return result ? [result] : [];
  });
}

export function parseUsersFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
): TwitterUser[] {
  return userResultsFromInstructions(instructions).flatMap((userResult): TwitterUser[] => {
    if (userResult.__typename !== "User") {
      return [];
    }

    const legacy = userResult.legacy;
    const core = userResult.core;
    const username = legacy?.screen_name ?? core?.screen_name;
    if (!userResult.rest_id || !username) {
      return [];
    }

    return [
      {
        id: userResult.rest_id,
        username,
        name: legacy?.name ?? core?.name ?? username,
        description: legacy?.description ?? undefined,
        followersCount: legacy?.followers_count ?? undefined,
        followingCount: legacy?.friends_count ?? undefined,
        isBlueVerified: userResult.is_blue_verified ?? undefined,
        profileImageUrl:
          legacy?.profile_image_url_https ?? userResult.avatar?.image_url ?? undefined,
        createdAt: legacy?.created_at ?? core?.created_at ?? undefined,
      },
    ];
  });
}
