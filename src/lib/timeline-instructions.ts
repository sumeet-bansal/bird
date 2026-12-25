import { uniqBy } from "es-toolkit";
import { summarizeIssues, validate } from "./decode.js";
import {
  type GraphqlTweetResult,
  type TimelineEntry,
  type TimelineInstruction,
  TimelineEntrySchema,
} from "./graphql-schemas.js";
import { mapTweetResult } from "./tweet-mapping.js";
import type { TweetData, TwitterUser } from "./twitter-client-types.js";

/**
 * Each instruction's decoded entries, keyed by its `entries` array, so a page is decoded (and
 * warned about) once however many parsers read it.
 */
const decodedEntriesByList = new WeakMap<unknown[], TimelineEntry[]>();

/**
 * Decodes an instruction's entries one by one. A malformed entry costs only itself: it is
 * skipped with one stderr warning that names its issue paths, never its values.
 */
function decodeEntries(entries: unknown[]): TimelineEntry[] {
  const cached = decodedEntriesByList.get(entries);
  if (cached) {
    return cached;
  }
  const decoded = entries.flatMap((entry) => {
    const result = validate(TimelineEntrySchema, entry);
    if (result.success) {
      return [result.data];
    }
    console.error(`bird: skipped a malformed timeline entry (${summarizeIssues(result.error)})`);
    return [];
  });
  decodedEntriesByList.set(entries, decoded);
  return decoded;
}

/** Every well-formed entry in each instruction's `entries`, in order; the singular `entry` is not read. */
function decodedEntriesOf(instructions: TimelineInstruction[] | null | undefined): TimelineEntry[] {
  return (instructions ?? []).flatMap((instruction) => decodeEntries(instruction.entries ?? []));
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
  ].filter((result): result is GraphqlTweetResult => Boolean(result?.rest_id));
}

export interface ParseTweetsOptions {
  quoteDepth: number;
  includeRaw?: boolean;
}

export function parseTweetsFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
  quoteDepthOrOptions: number | ParseTweetsOptions,
): TweetData[] {
  const options: ParseTweetsOptions =
    typeof quoteDepthOrOptions === "number"
      ? { quoteDepth: quoteDepthOrOptions }
      : quoteDepthOrOptions;
  const { quoteDepth, includeRaw = false } = options;

  const tweets = decodedEntriesOf(instructions)
    // Paid ads; nothing downstream can tell them from organic tweets once parsed.
    .filter((entry) => !entry.entryId?.startsWith("promoted-"))
    .flatMap((entry) => collectTweetResultsFromEntry(entry))
    .flatMap((result) => {
      const mapped = mapTweetResult(result, { quoteDepth, includeRaw });
      return mapped ? [mapped] : [];
    });
  return uniqBy(tweets, (tweet) => tweet.id);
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

export function parseUsersFromInstructions(
  instructions: TimelineInstruction[] | null | undefined,
): TwitterUser[] {
  return decodedEntriesOf(instructions).flatMap((entry): TwitterUser[] => {
    const rawUserResult = entry.content?.itemContent?.user_results?.result;
    const userResult =
      rawUserResult?.__typename === "UserWithVisibilityResults" && rawUserResult.user
        ? rawUserResult.user
        : rawUserResult;

    if (!userResult || userResult.__typename !== "User") {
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
