import { describeHalt, readHalt } from "./halt.js";
import { type HomePage, homePageTitle } from "./home-page.js";
import { appendUnique } from "./paginate-cursor.js";
import { readArchiveEntry } from "./response-archive.js";
import type { StorePaths } from "./store/location.js";
import {
  type FinishedRead,
  isFinished,
  lastFailedRead,
  lastFinishedRead,
  readTimelineReads,
  type TimelineRead,
} from "./store/timelines.js";
import { readTimelinePage } from "./sync/timeline-page.js";
import { parseTweetsFromInstructions } from "./timeline-instructions.js";
import { normalizeQuoteDepth } from "./tweet-mapping.js";
import type { TweetData } from "./twitter-client-types.js";

/**
 * `bird home --synced` on a machine that syncs timelines: the reads `bird sync timelines` left in
 * the store. Nothing here makes a request, whatever state the reads are in.
 */

const MINUTE_MS = 60 * 1000;
/** A read this many of its page's intervals old is stale: a new one is half an interval overdue. */
const STALE_AFTER_INTERVALS = 1.5;
/** No read is stale sooner than this, so one late start at a short interval isn't a failure. */
const NEVER_STALE_BEFORE_MINUTES = 15;
/** How long to wait for a new read: a laptop that just woke has a run on its way. */
const WAIT_MS = 45 * 1000;
const POLL_MS = 1000;

export enum SyncedOutcome {
  Read = "read",
  Halted = "halted",
  Stale = "stale",
}

type SyncedAnswer =
  /** The tweets of the last finished read, or of every one after the time asked for, oldest first. */
  | { outcome: SyncedOutcome.Read; tweets: TweetData[] }
  /** Why there is no read to print, in one line. */
  | { outcome: SyncedOutcome.Halted | SyncedOutcome.Stale; why: string };

export type SyncedHomeEnvironment = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
};

function describeAge(read: FinishedRead | undefined, page: HomePage, now: Date): string {
  const title = homePageTitle(page);
  if (!read) {
    return `no ${title} read has finished yet`;
  }
  const minutes = Math.floor((now.getTime() - Date.parse(read.at)) / MINUTE_MS);
  return `the last finished ${title} read is ${minutes} min old (${read.at})`;
}

/** The same, or nothing when the reads can't be read: a halt is told either way. */
function describeAgeIfReadable(paths: StorePaths, page: HomePage, now: Date): string {
  try {
    const last = lastFinishedRead(readTimelineReads(paths, page));
    return ` Meanwhile ${describeAge(last, page, now)}.`;
  } catch {
    return "";
  }
}

/** What went wrong since the last finished read, as the job recorded it. */
function describeFailure(reads: readonly TimelineRead[]): string {
  const failed = lastFailedRead(reads.slice(reads.findLastIndex(isFinished) + 1));
  return failed
    ? `the last try, at ${failed.at}, failed: ${failed.cause}`
    : "no try since is on record, so `bird sync timelines` may not be running";
}

/**
 * The tweets of `reads` as `bird home` parses them, each with when its read was and its position
 * there, from 1. A tweet appears once in a read, and again in each other read that showed it.
 */
function tweetsOfReads(
  paths: StorePaths,
  reads: readonly FinishedRead[],
  includeRaw: boolean,
): TweetData[] {
  return reads.flatMap((read) =>
    read.responses
      .map((name) => {
        const page = readTimelinePage(readArchiveEntry(paths.archive, name));
        if (!page.ok) {
          throw new Error(`the archived response ${name} is not a page: ${page.cause}`);
        }
        return parseTweetsFromInstructions(page.instructions, {
          quoteDepth: normalizeQuoteDepth(),
          includeRaw,
        });
      })
      .reduce<TweetData[]>((all, tweets) => appendUnique(all, tweets, (tweet) => tweet.id), [])
      .map((tweet, index) => ({ ...tweet, readAt: read.at, position: index + 1 })),
  );
}

/** The tweets to print for `page`, waiting for a new read while the last is stale. */
export async function syncedTweets(
  request: {
    paths: StorePaths;
    page: HomePage;
    /** Minutes between two reads of the page by the timelines job. */
    everyMinutes: number;
    /** Every read that finished after this, in place of the last one. */
    since: Date | undefined;
    includeRaw: boolean;
  },
  env: SyncedHomeEnvironment,
): Promise<SyncedAnswer> {
  const { paths, page, since } = request;
  const staleMs =
    Math.max(request.everyMinutes * STALE_AFTER_INTERVALS, NEVER_STALE_BEFORE_MINUTES) * MINUTE_MS;
  const deadline = env.now().getTime() + WAIT_MS;
  for (;;) {
    const now = env.now();
    const halt = readHalt(paths.root);
    if (halt) {
      const why = `${describeHalt(halt)}${describeAgeIfReadable(paths, page, now)}`;
      return { outcome: SyncedOutcome.Halted, why };
    }
    const reads = readTimelineReads(paths, page);
    const last = lastFinishedRead(reads);
    if (last && now.getTime() - Date.parse(last.at) < staleMs) {
      const after = since?.getTime();
      const wanted =
        after === undefined
          ? [last]
          : reads.filter(isFinished).filter((read) => Date.parse(read.at) > after);
      return {
        outcome: SyncedOutcome.Read,
        tweets: tweetsOfReads(paths, wanted, request.includeRaw),
      };
    }
    if (now.getTime() >= deadline) {
      return {
        outcome: SyncedOutcome.Stale,
        why: `${describeAge(last, page, now)}; ${describeFailure(reads)}`,
      };
    }
    await env.sleep(POLL_MS);
  }
}
