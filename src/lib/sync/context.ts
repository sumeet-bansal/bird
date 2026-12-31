import { TweetContent, type TweetFacts } from "../store/index-facts.js";
import { readTooSoon } from "../store/thread-pages.js";
import type { Attempt } from "./state.js";

/**
 * Which requests would fill what a save's context still lacks, planned from what the index holds.
 * A save's context is its own conversation (thread, replies and the tweets above it), the tweets
 * it quotes three levels deep, and the first quoted tweet's own conversation. Each missing piece
 * takes the cheapest route that can supply it: the login-free embed endpoint for a single tweet,
 * its parent and what it quotes; the logged-in API for conversations and a long post's full text.
 */

export enum ContextRoute {
  Embed = "embed",
  LoggedIn = "logged-in",
}

export enum ContextNeed {
  /** The save's own conversation. */
  Conversation = "conversation",
  /** The same once more, for what the author added after the first read. */
  LaterConversation = "later conversation",
  /** The save itself, which the logged-in API withholds and the embed endpoint may still serve. */
  Tweet = "tweet",
  /** A tweet in the chain of quotes. */
  Quote = "quote",
  /** A tweet in the chain of replies above the save. */
  Parent = "parent",
  /** The first quoted tweet's own conversation. */
  QuoteConversation = "quote conversation",
  /** The full text of a quoted long post only an embed answer shows. */
  FullText = "full text",
  /** The next page of the author's cut-short thread. */
  Thread = "thread",
}

export type ContextRequest = {
  route: ContextRoute;
  need: ContextNeed;
  tweetId: string;
  cursor?: string;
};

/** How long after a save was published its conversation may be read for the second time. */
const READ_AGAIN_AFTER_MS = 48 * 60 * 60 * 1000;
const QUOTE_DEPTH = 3;
/** Chains stop here, and end cleanly on a loop. */
const MAX_CHAIN = 64;

export function requestKey(request: ContextRequest): string {
  return `${request.route}:${request.tweetId}:${request.cursor ?? ""}`;
}

type Facts = (tweetId: string) => TweetFacts | undefined;

function hasContent(facts: TweetFacts | undefined): facts is TweetFacts {
  return facts !== undefined && facts.content !== TweetContent.None;
}

/** The embed request for a tweet with no stored content, unless an embed answer already settled it. */
function embedFor(
  tweetId: string,
  facts: TweetFacts | undefined,
  need: ContextNeed,
): ContextRequest[] {
  return facts?.embedAnswered ? [] : [{ route: ContextRoute.Embed, need, tweetId }];
}

/** Requests for the chain of quotes below `saveId`, as far as the stored tweets name it. */
function planQuotes(saveId: string, save: TweetFacts, facts: Facts): ContextRequest[] {
  const requests: ContextRequest[] = [];
  const seen = new Set([saveId]);
  let quoted = save.quotes;
  for (let level = 1; level <= QUOTE_DEPTH && quoted !== null && !seen.has(quoted); level += 1) {
    seen.add(quoted);
    const known = facts(quoted);
    if (!hasContent(known)) {
      // What it quotes in turn is unknown until it is stored.
      return [...requests, ...embedFor(quoted, known, ContextNeed.Quote)];
    }
    if (known.truncated && !known.unavailable) {
      requests.push({ route: ContextRoute.LoggedIn, need: ContextNeed.FullText, tweetId: quoted });
    } else if (level === 1 && known.conversationAt === null && !known.unavailable) {
      requests.push({
        route: ContextRoute.LoggedIn,
        need: ContextNeed.QuoteConversation,
        tweetId: quoted,
      });
    }
    quoted = known.quotes;
  }
  return requests;
}

/** Requests for the tweets above `save`: each one's whole text, up to the first not stored. */
function planParents(saveId: string, save: TweetFacts, facts: Facts): ContextRequest[] {
  const requests: ContextRequest[] = [];
  const seen = new Set([saveId]);
  let parent = save.inReplyTo;
  while (parent !== null && !seen.has(parent) && seen.size < MAX_CHAIN) {
    seen.add(parent);
    const known = facts(parent);
    if (!hasContent(known)) {
      return [...requests, ...embedFor(parent, known, ContextNeed.Parent)];
    }
    if (known.truncated && !known.unavailable) {
      requests.push({ route: ContextRoute.LoggedIn, need: ContextNeed.FullText, tweetId: parent });
    }
    parent = known.inReplyTo;
  }
  return requests;
}

/**
 * Whether a save's conversation is due its second read: the newest one stored was read too soon
 * after publication to hold what the author went on to add. A second read is never too soon, so
 * there is no third.
 */
export function isDueSecondRead(save: TweetFacts | undefined, now: Date): boolean {
  return (
    save !== undefined &&
    !save.unavailable &&
    save.publishedAt !== null &&
    save.conversationAt !== null &&
    readTooSoon(save.conversationAt, save.publishedAt) &&
    now.getTime() - save.publishedAt >= READ_AGAIN_AFTER_MS
  );
}

/**
 * Every request the index's facts call for on one save, most useful first. The first read of the
 * save's own conversation comes alone, because its response may close every other gap.
 */
export function planSave(saveId: string, facts: Facts, now: Date): ContextRequest[] {
  const save = facts(saveId);
  if (!save || (save.conversationAt === null && !save.unavailable)) {
    return [{ route: ContextRoute.LoggedIn, need: ContextNeed.Conversation, tweetId: saveId }];
  }
  if (!hasContent(save)) {
    return embedFor(saveId, save, ContextNeed.Tweet);
  }
  const again: ContextRequest[] = isDueSecondRead(save, now)
    ? [{ route: ContextRoute.LoggedIn, need: ContextNeed.LaterConversation, tweetId: saveId }]
    : [];
  const thread: ContextRequest[] =
    save.threadCursor === null
      ? []
      : [
          {
            route: ContextRoute.LoggedIn,
            need: ContextNeed.Thread,
            tweetId: saveId,
            cursor: save.threadCursor,
          },
        ];
  return [
    ...again,
    ...planQuotes(saveId, save, facts),
    ...planParents(saveId, save, facts),
    ...thread,
  ];
}

const ATTEMPTS_BEFORE_PARKING = 3;
const PARKED_FOR_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Whether a request that already failed is left alone for now. Three failures park it for a week,
 * behind everything else; it is then tried once more each week, since a transient failure
 * shouldn't be permanent.
 */
export function isParked(attempt: Attempt | undefined, now: Date): boolean {
  return (
    attempt !== undefined &&
    attempt.count >= ATTEMPTS_BEFORE_PARKING &&
    now.getTime() - Date.parse(attempt.lastAt) < PARKED_FOR_MS
  );
}
