import { countBy, partition, uniqBy } from "es-toolkit";
import { type Halt, nextHaltCheck, readHalt } from "../halt.js";
import { HomePage } from "../home-page.js";
import { storedChatIds } from "../store/grok-chats.js";
import type { TweetFacts } from "../store/index-facts.js";
import { readFollowReads, readLedgerWalks } from "../store/ledger-read.js";
import { LedgerList, SaveStatus, WalkKind } from "../store/ledger-schema.js";
import type { StorePaths } from "../store/location.js";
import {
  type FinishedRead,
  lastFailedRead,
  lastFinishedRead,
  readTimelineReads,
} from "../store/timelines.js";
import { accountRequests } from "./account-requests.js";
import { ContextNeed, ContextRoute, isParked, planSave, requestKey } from "./context.js";
import { EMBED_DAILY_ALLOWANCE } from "./embed.js";
import { GROK_DAILY_REQUESTS, nextGrokRun } from "./grok-run.js";
import { awaitsRemovalWhy, Ledger } from "./ledger.js";
import { reachedListEnd, SAVE_LISTS, walkEndOf } from "./lists.js";
import {
  followReadIsDue,
  fullWalkIsDue,
  type SyncSettings,
  TIMELINES_DAILY_REQUESTS,
} from "./run.js";
import {
  countByOperation,
  embedRequestsInWindow,
  grokRequestsInWindow,
  type LastRun,
  readState,
  requestsInWindow,
} from "./state.js";
import { provesAbsence } from "./walk.js";

/**
 * What `bird sync --status` and `--dry-run` print. Both only read the store: neither takes the
 * writer lock, sends a request, or changes a file.
 */

type WalkSummary = { id: string; kind: WalkKind; pages: number; ended: string | null };

type ListStatus = {
  present: number;
  removed: number;
  removalsWithoutReason: number;
  /**
   * Present saves that the last walk to the list's end didn't show: they lie below where the list
   * ended. Null until a walk has reached the end.
   */
  belowListEnd: number | null;
  /** The walks still being read, and the last one that closed. */
  openWalks: WalkSummary[];
  lastClosedWalk: WalkSummary | null;
  /** When the last head read that read the list without a gap completed; null before the first. */
  headReadAt: string | null;
};

/** What is on record of a home page: null where there has been none. */
type PageStatus = {
  /** Minutes between two reads by `bird sync timelines`; null on a machine that doesn't run it. */
  everyMinutes: number | null;
  lastRead: { at: string; responses: number; missed?: FinishedRead["missed"] } | null;
  lastFailure: { at: string; cause: string } | null;
};

export type SyncStatus = {
  store: string;
  /** The halt in force, and when a command may next check it: null if only a person clears it. */
  halt: (Halt & { nextCheckAt: string | null }) | null;
  lastRun: LastRun | null;
  collections: Record<LedgerList, ListStatus>;
  /** When both follow lists were last read whole. */
  followsReadAt: string | null;
  timelines: Record<HomePage, PageStatus>;
  /** The chats with Grok: whether this machine reads them, how many are stored, and its runs. */
  grok: {
    enabled: boolean;
    chats: number;
    lastRun: LastRun | null;
    /** When the next read is due; null when it is due now. */
    nextDueAt: string | null;
  };
  requests: {
    /** Sync's logged-in requests in the last 24 hours, against its cap. */
    sync: { cap: number; sent: number; left: number; byOperation: Record<string, number> };
    /** The same for `bird sync timelines`, which has a cap of its own. */
    timelines: { cap: number; sent: number; left: number };
    /** What `bird sync grok` sent to grok.com. Its requests to X are among `otherCommands`. */
    grok: { cap: number; sent: number; left: number };
    /** Every bird command's logged-in requests in the last 24 hours, against the account's limit. */
    account: { cap: number; sent: number; left: number };
    /** The part of the account's that anything but `bird sync` made, `sync timelines` included. */
    otherCommands: Record<string, number>;
    embed: { allowance: number; sent: number };
  };
  /** Fetches that were sent and didn't deliver, waiting for another try. */
  pendingRetries: number;
};

function pageStatus(paths: StorePaths, page: HomePage, settings: SyncSettings): PageStatus {
  const reads = readTimelineReads(paths, page);
  const finished = lastFinishedRead(reads);
  const failed = lastFailedRead(reads);
  return {
    everyMinutes: settings.timelines?.[page] ?? null,
    lastRead: finished
      ? {
          at: finished.at,
          responses: finished.responses.length,
          ...(finished.missed ? { missed: finished.missed } : {}),
        }
      : null,
    lastFailure: failed ? { at: failed.at, cause: failed.cause } : null,
  };
}

export function readStatus(paths: StorePaths, settings: SyncSettings, now: Date): SyncStatus {
  const state = readState(paths.state);
  const halt = readHalt(paths.root);
  const nextCheck = halt && nextHaltCheck(halt);
  const ledger = new Ledger(paths);
  const recent = requestsInWindow(state.requests, now);
  const account = accountRequests(paths, state.requests, now);
  const timelines = requestsInWindow(readState(paths.timelinesState).requests, now).length;
  const grok = readState(paths.grokState);
  const grokSent = grokRequestsInWindow(grok, now).length;
  const statusOf = (list: LedgerList): ListStatus => {
    const entries = ledger.entries(list);
    const counts = countBy(entries, (entry) => entry.status);
    const walks = readLedgerWalks(paths.root, list);
    const lastClosed = walks.at(-1);
    const headRead = walks.findLast((walk) => {
      const end = walkEndOf(walk.ended);
      return walk.kind === WalkKind.Head && end !== undefined && provesAbsence(end);
    });
    const toTheEnd = walks.findLast((walk) => reachedListEnd(walkEndOf(walk.ended)));
    return {
      present: counts[SaveStatus.Present] ?? 0,
      removed: counts[SaveStatus.Removed] ?? 0,
      removalsWithoutReason: entries.filter(awaitsRemovalWhy).length,
      belowListEnd: toTheEnd
        ? entries.filter(
            (entry) =>
              entry.status === SaveStatus.Present &&
              Date.parse(entry.lastSeen) < Date.parse(toTheEnd.startedAt),
          ).length
        : null,
      openWalks: state.openWalks
        .filter((walk) => walk.list === list)
        .map((walk) => ({ id: walk.id, kind: walk.kind, pages: walk.pages.length, ended: null })),
      headReadAt: headRead?.closedAt ?? null,
      lastClosedWalk: lastClosed
        ? {
            id: lastClosed.id,
            kind: lastClosed.kind,
            pages: lastClosed.pages.length,
            ended: lastClosed.ended,
          }
        : null,
    };
  };
  return {
    store: paths.root,
    halt: halt ? { ...halt, nextCheckAt: nextCheck?.toISOString() ?? null } : null,
    lastRun: state.lastRun ?? null,
    collections: {
      [LedgerList.Likes]: statusOf(LedgerList.Likes),
      [LedgerList.Bookmarks]: statusOf(LedgerList.Bookmarks),
    },
    followsReadAt: readFollowReads(paths.root).at(-1)?.closedAt ?? null,
    timelines: {
      [HomePage.ForYou]: pageStatus(paths, HomePage.ForYou, settings),
      [HomePage.Following]: pageStatus(paths, HomePage.Following, settings),
    },
    grok: {
      enabled: settings.grok,
      chats: storedChatIds(paths).length,
      lastRun: grok.lastRun ?? null,
      nextDueAt: nextGrokRun(grok, now)?.toISOString() ?? null,
    },
    requests: {
      sync: {
        cap: settings.dailyRequests,
        sent: recent.length,
        left: Math.max(0, settings.dailyRequests - recent.length),
        byOperation: countByOperation(recent),
      },
      timelines: {
        cap: TIMELINES_DAILY_REQUESTS,
        sent: timelines,
        left: Math.max(0, TIMELINES_DAILY_REQUESTS - timelines),
      },
      grok: {
        cap: GROK_DAILY_REQUESTS,
        sent: grokSent,
        left: Math.max(0, GROK_DAILY_REQUESTS - grokSent),
      },
      account: {
        cap: settings.accountDailyRequests,
        sent: account.total,
        left: Math.max(0, settings.accountDailyRequests - account.total),
      },
      otherCommands: account.others,
      embed: {
        allowance: EMBED_DAILY_ALLOWANCE,
        sent: embedRequestsInWindow(state.embedHours, now),
      },
    },
    pendingRetries: Object.keys(state.attempts).length,
  };
}

export type DryRunPlan = {
  /** Logged-in requests sync's cap and the account's limit leave for the run. */
  requestsLeft: number;
  halted: boolean;
  /** One per step that would send requests, in the order a run takes them, each a lower bound. */
  steps: Array<{ step: string; route: ContextRoute; atLeast: number }>;
  /** The first context requests the run would make, by tweet. */
  context: Array<{ tweetId: string; route: ContextRoute; need: string }>;
};

const CONTEXT_SHOWN = 50;
/** A head read takes at least three pages of known saves and one page of re-read. */
const HEAD_READ_REQUESTS = 4;

/** What a run started now would request, from the store alone. */
export function planDryRun(
  paths: StorePaths,
  settings: SyncSettings,
  facts: (tweetId: string) => TweetFacts | undefined,
  now: Date,
): DryRunPlan {
  const state = readState(paths.state);
  const ledger = new Ledger(paths);
  const loggedIn = (step: string, atLeast: number) => ({
    step,
    route: ContextRoute.LoggedIn,
    atLeast,
  });
  const fullWalk = (list: LedgerList, everyDays: number) => {
    if (!fullWalkIsDue(paths, state, list, everyDays, now)) {
      return [];
    }
    const last = readLedgerWalks(paths.root, list).findLast((walk) => walk.kind === WalkKind.Full);
    return [loggedIn(`walk of all ${list}`, last?.pages.length ?? 1)];
  };
  const planned = SAVE_LISTS.flatMap((list) =>
    ledger
      .entries(list)
      .filter((entry) => entry.status === SaveStatus.Present)
      .flatMap((entry) =>
        planSave(entry.tweetId, facts, now)
          .filter((request) => !isParked(state.attempts[requestKey(request)], now))
          .slice(0, 1),
      ),
  );
  // A run reads the conversations due a second read before it fills older saves' context.
  const [again, rest] = partition(
    planned,
    (request) => request.need === ContextNeed.LaterConversation,
  );
  const context = uniqBy([...again, ...rest], requestKey);
  const byRoute = countBy(context, (request) => request.route);
  const removalReasons = SAVE_LISTS.flatMap((list) =>
    ledger.entries(list).filter(awaitsRemovalWhy),
  ).length;
  const embedRequests = (byRoute[ContextRoute.Embed] ?? 0) + removalReasons;
  return {
    requestsLeft: Math.max(
      0,
      Math.min(
        settings.dailyRequests - requestsInWindow(state.requests, now).length,
        settings.accountDailyRequests - accountRequests(paths, state.requests, now).total,
      ),
    ),
    halted: readHalt(paths.root) !== undefined,
    steps: [
      loggedIn("account check", 1),
      loggedIn("head of bookmarks", HEAD_READ_REQUESTS),
      loggedIn("head of likes", HEAD_READ_REQUESTS),
      ...fullWalk(LedgerList.Bookmarks, settings.bookmarksWalkDays),
      ...fullWalk(LedgerList.Likes, settings.likesWalkDays),
      ...(followReadIsDue(paths, state, now) ? [loggedIn("following and followers", 2)] : []),
      loggedIn("context of saves", byRoute[ContextRoute.LoggedIn] ?? 0),
      // One more embed request opens the route: the tweet known to exist.
      {
        step: "context and removal reasons by the embed endpoint",
        route: ContextRoute.Embed,
        atLeast: embedRequests === 0 ? 0 : embedRequests + 1,
      },
    ],
    context: context
      .slice(0, CONTEXT_SHOWN)
      .map((request) => ({ tweetId: request.tweetId, route: request.route, need: request.need })),
  };
}
