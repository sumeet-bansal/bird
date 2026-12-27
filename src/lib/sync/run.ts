import { chunk } from "es-toolkit";
import { clearHalt, readHalt } from "../halt.js";
import { findArchiveEntry, readArchiveEntry } from "../response-archive.js";
import type { IndexBuildResult } from "../store/index-build.js";
import type { TweetFacts } from "../store/index-facts.js";
import { readFollowReads, readLedgerWalks } from "../store/ledger-read.js";
import { LedgerList, SaveStatus, WalkKind } from "../store/ledger-schema.js";
import type { StorePaths } from "../store/location.js";
import {
  ContextNeed,
  type ContextRequest,
  ContextRoute,
  isParked,
  planSave,
  requestKey,
} from "./context.js";
import { EmbedAnswer } from "./embed.js";
import type { EmbedRoute } from "./embed-route.js";
import type { StoreIndex } from "./index-port.js";
import {
  applyRemoval,
  applyRemovalWhy,
  awaitsRemovalWhy,
  Ledger,
  rankOf,
  readAccount,
  recordClosedWalk,
  recordFollowRead,
  walkId,
  writeAccount,
} from "./ledger.js";
import { isValidPage, listOperation, readListPage, type RecordedPage } from "./list-page.js";
import {
  FollowListName,
  isSaveList,
  reachedListEnd,
  RemovalWhy,
  SAVE_LISTS,
  stillServedWhy,
  WalkEnd,
  walkEndOf,
  type WalkedList,
} from "./lists.js";
import { SyncOutcome } from "./outcome.js";
import {
  DAY_MS,
  type OpenWalk,
  requestsInWindow,
  type SyncState,
  type SyncStateStore,
} from "./state.js";
import { type Stop, StopReason, type SyncGate } from "./sync-gate.js";
import {
  bookmarkSavedAt,
  type HeadDepth,
  headIsDeepEnough,
  removalsAtClose,
  viewWalk,
  walkEnd,
  WalkPhase,
} from "./walk.js";

/**
 * One sync run: the account check, the heads of Bookmarks and Likes, context for the new saves,
 * the weekly and monthly walks, the follow lists, then context for older saves. Every logged-in
 * request goes through the run's gate, which holds the limits; this module decides what to ask
 * next from what the store shows.
 */

/**
 * What a run asks of Twitter with the account's session: reads, and nothing else. Each call's
 * answer is read from the responses the gate archived, so the calls return nothing a run uses
 * beyond the account's identity.
 */
export interface SyncReader {
  /** One request, to the pinned account check. */
  checkAccount(): Promise<{ success: boolean; user?: { id: string; username: string } }>;
  captureLikesPage(options: {
    requestId: string;
    userId: string;
    count: number;
    cursor?: string;
  }): Promise<unknown>;
  captureBookmarksPage(options: {
    requestId: string;
    count: number;
    cursor?: string;
  }): Promise<unknown>;
  captureTweetDetailPage(options: {
    requestId: string;
    tweetId: string;
    cursor?: string;
  }): Promise<unknown>;
  getFollowing(userId: string, count?: number, cursor?: string): Promise<unknown>;
  getFollowersViaRest(userId: string, count: number, cursor?: string): Promise<unknown>;
}

export type SyncSettings = {
  /** Logged-in requests sync may send in any 24 hours. */
  dailyRequests: number;
  /** Days between two walks of all of Bookmarks, and of all of Likes. */
  bookmarksWalkDays: number;
  likesWalkDays: number;
};

export const DEFAULT_SYNC_SETTINGS: SyncSettings = {
  dailyRequests: 1500,
  bookmarksWalkDays: 7,
  likesWalkDays: 30,
};

/** The most requests a day the walk of all of Likes takes; it resumes from its cursor the next day. */
const LIKES_WALK_DAILY_REQUESTS = 600;
/** The Bookmarks head read goes on through the saves of this many days. */
const BOOKMARKS_HEAD_DAYS = 30;
const FOLLOW_LIST_DAYS = 7;
/** Follow lists that couldn't both be read whole are tried again after a day. */
const FOLLOW_LIST_RETRY_DAYS = 1;
const FOLLOWS_KEY = "follows";
const LIST_PAGE_SIZE = 20;
const FOLLOW_PAGE_SIZE = 100;
/** A page that stays bad after this many answers, or a request that got none, is given up on. */
const PAGE_TRIES = 3;
/** Pages that stay bad a walk reads on past. More, and it gives up: bad pages can lead in circles. */
const BAD_PAGES_READ_PAST = 5;
/** Requests one save's context may take in a run, so one save can't hold the run. */
const REQUESTS_PER_SAVE = 8;
/** Saves whose context is fetched before the index is brought up to date once. */
const SAVES_PER_INDEX_UPDATE = 25;
/** Pages of an author's cut-short thread followed for one save in a run. */
const THREAD_PAGES_PER_SAVE = 3;

/** Whether something last done at `at` and due every `everyDays` is due at `now`. */
function isDue(at: string | undefined, everyDays: number, now: Date): boolean {
  return at === undefined || now.getTime() - Date.parse(at) >= everyDays * DAY_MS;
}

/** Whether both follow lists are due a read: a week after the last whole one, a day after a failed try. */
export function followReadIsDue(paths: StorePaths, state: SyncState, now: Date): boolean {
  const last = readFollowReads(paths.root).at(-1);
  return (
    isDue(last?.closedAt, FOLLOW_LIST_DAYS, now) &&
    isDue(state.attempts[FOLLOWS_KEY]?.lastAt, FOLLOW_LIST_RETRY_DAYS, now)
  );
}

/**
 * Whether a walk of the whole of `list` is due: one is open, or the last walk that set out to
 * read the whole list, or read it to its end from the head, closed long enough ago.
 */
export function fullWalkIsDue(
  paths: StorePaths,
  state: SyncState,
  list: LedgerList,
  everyDays: number,
  now: Date,
): boolean {
  const open = state.openWalks.some((walk) => walk.list === list && walk.kind === WalkKind.Full);
  const last = readLedgerWalks(paths.root, list).findLast(
    (walk) => walk.kind === WalkKind.Full || reachedListEnd(walkEndOf(walk.ended)),
  );
  return open || isDue(last?.closedAt, everyDays, now);
}

export type RunDeps = {
  paths: StorePaths;
  settings: SyncSettings;
  reader: SyncReader;
  gate: SyncGate;
  state: SyncStateStore;
  embed: EmbedRoute;
  index: StoreIndex;
  now: () => Date;
  stopRequested: () => boolean;
  /** Whether this run still holds the writer lock. */
  holdsStore: () => boolean;
};

export type RunReport = {
  outcome: SyncOutcome;
  detail?: string;
  added: Record<LedgerList, number>;
  removed: Record<LedgerList, number>;
  requests: { loggedIn: number; embed: number };
  /** The walks this run closed, with how each ended. */
  walks: Array<{ id: string; ended: WalkEnd }>;
  /** Archived responses the index could read nothing from, each with why. */
  problemResponses: IndexBuildResult["problemResponses"];
};

/** Unwinds a run the gate has stopped. */
class RunStopped extends Error {}

function outcomeOfStop(stop: Stop): SyncOutcome {
  switch (stop.reason) {
    case StopReason.Budget:
      return SyncOutcome.Budget;
    case StopReason.Halted:
      return SyncOutcome.Halted;
    case StopReason.Signal:
    case StopReason.Failed:
      return SyncOutcome.Error;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Whether a walk takes no further page. */
function isFinished(phase: WalkPhase): boolean {
  switch (phase) {
    case WalkPhase.Closed:
    case WalkPhase.Stalled:
      return true;
    case WalkPhase.Descent:
    case WalkPhase.Reread:
      return false;
  }
}

type WalkPolicy = {
  /** Whether the descent has read deep enough to turn to the head re-read. */
  deepEnough?: (depth: HeadDepth) => boolean;
  /** How many more requests this walk may take now; it stays open when none are left. */
  requestsLeft?: () => number;
  deepWalk: boolean;
};

type WalkResult = {
  /** The saves the walk added to the ledger. */
  added: string[];
  /** How the walk closed; undefined when it is still open. */
  end: WalkEnd | undefined;
  /** The archive records of the pages that count as coverage, once the walk has closed. */
  validPages: string[];
};

export class SyncRun {
  private readonly ledger: Ledger;
  private readonly report: RunReport = {
    outcome: SyncOutcome.Complete,
    added: { [LedgerList.Likes]: 0, [LedgerList.Bookmarks]: 0 },
    removed: { [LedgerList.Likes]: 0, [LedgerList.Bookmarks]: 0 },
    requests: { loggedIn: 0, embed: 0 },
    walks: [],
    problemResponses: [],
  };
  /** Context requests this run already made, so a request that didn't deliver isn't repeated. */
  private readonly asked = new Set<string>();
  private userId = "";
  /** What went wrong with each save list whose head this run couldn't read. */
  private readonly unreadHeads = new Map<LedgerList, string>();
  /** Thread pages asked for each save, counted over the whole run. */
  private readonly threadPages = new Map<string, number>();

  constructor(private readonly deps: RunDeps) {
    this.ledger = new Ledger(deps.paths);
  }

  /** Runs everything due, or only the context of `tweetId` when one is given. */
  async execute(tweetId?: string): Promise<RunReport> {
    try {
      this.recover();
      await this.checkAccount();
      if (tweetId === undefined) {
        await this.everythingDue();
      } else {
        this.updateIndex();
        await this.fillContexts([tweetId]);
      }
    } catch (error) {
      const stop = this.deps.gate.stop;
      return stop
        ? this.finish(outcomeOfStop(stop), stop.detail)
        : this.finish(SyncOutcome.Error, describe(error));
    }
    return this.finish(SyncOutcome.Complete, undefined);
  }

  /**
   * `--resume`: the one account check the halt allows, which clears the halt only if it passes.
   * With no halt in force it requests nothing.
   */
  async resume(): Promise<RunReport> {
    const { paths, gate } = this.deps;
    if (!readHalt(paths.root)) {
      return this.conclude(SyncOutcome.Complete, "no halt is in force");
    }
    try {
      // First, while the record of each request that a killed run sent is still kept.
      this.recover();
      await this.checkAccount();
    } catch (error) {
      const detail = gate.stop?.detail ?? describe(error);
      return this.finish(SyncOutcome.Halted, `the halt stays: ${detail}`);
    }
    clearHalt(paths.root);
    return this.finish(SyncOutcome.Complete, "the account check passed; the halt is cleared");
  }

  private async everythingDue(): Promise<void> {
    const { settings } = this.deps;
    const fresh = [
      ...(await this.headWalk(LedgerList.Bookmarks)),
      ...(await this.headWalk(LedgerList.Likes)),
    ];
    this.updateIndex();
    await this.fillContexts(fresh);
    await this.fullWalkIfDue(LedgerList.Bookmarks, settings.bookmarksWalkDays);
    await this.fullWalkIfDue(LedgerList.Likes, settings.likesWalkDays);
    await this.explainRemovals();
    await this.followListsIfDue();
    this.updateIndex();
    await this.fillContexts(
      SAVE_LISTS.flatMap((list) =>
        this.ledger
          .entries(list)
          .filter((entry) => entry.status === SaveStatus.Present)
          .map((entry) => entry.tweetId),
      ),
    );
  }

  /** Throws, writing nothing, when another run holds the store: its ledger is the newer one. */
  private requireStore(): void {
    if (!this.deps.holdsStore()) {
      throw new Error("another process took the store's lock");
    }
  }

  private flushLedger(): void {
    this.requireStore();
    this.ledger.flush();
  }

  /** Brings the index up to date with what was fetched and the ledger as written. */
  private updateIndex(): void {
    this.requireStore();
    this.report.problemResponses.push(...this.deps.index.update().problemResponses);
  }

  /** Writes the ledger and brings the index up to date, whatever ended the run. */
  private finish(ended: SyncOutcome, why: string | undefined): RunReport {
    if (!this.deps.holdsStore()) {
      // Another run writes the store now; what this one received is in the archive.
      this.report.outcome = SyncOutcome.Error;
      this.report.detail = why ?? "another process took the store's lock";
      return this.report;
    }
    // A run that couldn't read a list isn't a success, its cap spent or not: a collector that
    // stopped collecting would look healthy to whatever watches the outcome.
    const unread = this.unreadHeads.size > 0 && ended !== SyncOutcome.Halted;
    const outcome = unread ? SyncOutcome.Error : ended;
    const detail = [...this.unreadHeads.values(), why].filter(Boolean).join("; ") || undefined;
    try {
      this.flushLedger();
      this.updateIndex();
    } catch (error) {
      // A run that already ended badly keeps its first reason.
      if (outcome === SyncOutcome.Complete || outcome === SyncOutcome.Budget) {
        return this.conclude(
          SyncOutcome.Error,
          [detail, describe(error)].filter(Boolean).join("; "),
        );
      }
    }
    return this.conclude(outcome, detail);
  }

  private conclude(outcome: SyncOutcome, detail: string | undefined): RunReport {
    const { gate, embed, state, now } = this.deps;
    this.report.outcome = outcome;
    this.report.requests = { loggedIn: gate.sent, embed: embed.requests };
    if (detail !== undefined) {
      this.report.detail = detail;
    }
    state.setLastRun({
      outcome,
      at: now().toISOString(),
      ...(detail === undefined ? {} : { detail }),
    });
    return this.report;
  }

  /** Ends the run when the gate has stopped it or a stop signal arrived. */
  private checkStop(): void {
    const { gate, stopRequested } = this.deps;
    if (!gate.stop && stopRequested()) {
      gate.stop = { reason: StopReason.Signal, detail: "stopped by a signal" };
    }
    if (gate.stop) {
      throw new RunStopped();
    }
  }

  private loadPage(list: WalkedList, name: string): RecordedPage {
    return readListPage(list, name, readArchiveEntry(this.deps.paths.archive, name));
  }

  /** Enters a page's members into the ledger. Returns the saves the ledger didn't hold before. */
  private sightPage(list: WalkedList, page: RecordedPage): string[] {
    if (!isSaveList(list)) {
      return [];
    }
    const fresh = page.items.filter((item) => !this.ledger.holds(list, item.id));
    for (const item of page.items) {
      this.ledger.sight(list, {
        tweetId: item.id,
        at: page.fetchedAt,
        response: page.response,
        sortIndex: item.sortIndex,
        rank: item.rank,
      });
    }
    return fresh.map((item) => item.id);
  }

  /**
   * Picks up what an earlier run left. A response that arrived and was archived just before the
   * run died joins its walk, so the request isn't sent again, and the pages of open walks are
   * entered into the ledger. Only a walk of a whole save list goes on from where it stopped: a
   * head read and a follow-list read start over.
   */
  private recover(): void {
    const { paths, state } = this.deps;
    for (const walk of state.current.openWalks) {
      if (
        isSaveList(walk.list) &&
        readLedgerWalks(paths.root, walk.list).some((closed) => closed.id === walk.id)
      ) {
        state.dropOpenWalk(walk.id);
        continue;
      }
      const known = new Set(walk.pages);
      const adopted = state.current.requests
        .filter(
          (request) =>
            request.purpose === walk.id && request.operation === listOperation(walk.list),
        )
        .flatMap((request) => {
          const name =
            request.answered ??
            findArchiveEntry(paths.archive, request.operation, request.id, new Date(request.at));
          if (name === undefined) {
            return [];
          }
          if (request.answered === undefined) {
            state.markAnswered(request.id, name);
          }
          return known.has(name) ? [] : [name];
        });
      const record = adopted.length > 0 ? { ...walk, pages: [...walk.pages, ...adopted] } : walk;
      const pages = record.pages.map((name) => this.loadPage(walk.list, name));
      for (const page of pages) {
        this.sightPage(walk.list, page);
      }
      const { phase } = viewWalk(pages, { followList: !isSaveList(record.list) });
      if (isFinished(phase)) {
        // A walk killed while it was closing closes as it would have, before anything newer.
        this.close(record, pages);
      } else if (record.kind === WalkKind.Head || !isSaveList(record.list)) {
        this.close(record, pages, WalkEnd.Abandoned);
      } else if (record !== walk) {
        state.putOpenWalk(record);
      }
    }
    this.flushLedger();
  }

  /**
   * Confirms the session is valid and belongs to the store's account. A lock or a rejected
   * session halts, through the gate; no clear answer ends the run without halting.
   */
  private async checkAccount(): Promise<void> {
    const { gate, reader, paths } = this.deps;
    const { result } = await gate.during({ label: "account check" }, async () => {
      try {
        return await reader.checkAccount();
      } catch {
        return undefined;
      }
    });
    this.checkStop();
    if (!result?.success || !result.user) {
      throw new Error("the account check gave no clear answer");
    }
    const account = readAccount(paths);
    if (account && account.userId !== result.user.id) {
      throw new Error("the signed-in account is not the account this store belongs to");
    }
    if (account?.username !== result.user.username) {
      writeAccount(paths, { userId: result.user.id, username: result.user.username });
    }
    this.userId = result.user.id;
  }

  /** A walk id no other walk of the list has: its start time, moved on a second while taken. */
  private freshWalkId(list: WalkedList, startedAt: Date): string {
    const { paths, state } = this.deps;
    const taken = new Set([
      ...state.current.openWalks.map((walk) => walk.id),
      ...(isSaveList(list) ? readLedgerWalks(paths.root, list).map((walk) => walk.id) : []),
    ]);
    for (let time = startedAt.getTime(); ; time += 1000) {
      const id = walkId(list, new Date(time));
      if (!taken.has(id)) {
        return id;
      }
    }
  }

  private openWalk(list: WalkedList, kind: WalkKind): OpenWalk {
    const startedAt = this.deps.now();
    const walk: OpenWalk = {
      id: this.freshWalkId(list, startedAt),
      list,
      kind,
      startedAt: startedAt.toISOString(),
      pages: [],
    };
    this.deps.state.putOpenWalk(walk);
    return walk;
  }

  private async requestListPage(walk: OpenWalk, cursor: string | null): Promise<void> {
    const { reader } = this.deps;
    const at = cursor === null ? {} : { cursor };
    try {
      switch (walk.list) {
        case LedgerList.Likes:
          await reader.captureLikesPage({
            requestId: walk.id,
            userId: this.userId,
            count: LIST_PAGE_SIZE,
            ...at,
          });
          return;
        case LedgerList.Bookmarks:
          await reader.captureBookmarksPage({ requestId: walk.id, count: LIST_PAGE_SIZE, ...at });
          return;
        case FollowListName.Following:
          await reader.getFollowing(this.userId, FOLLOW_PAGE_SIZE, cursor ?? undefined);
          return;
        case FollowListName.Followers:
          await reader.getFollowersViaRest(this.userId, FOLLOW_PAGE_SIZE, cursor ?? undefined);
          return;
      }
    } catch {
      // What the request achieved is read from the responses the gate archived, not from here.
    }
  }

  /**
   * Sends the request for one page and records every response it received in the walk, before
   * anything else acts on them.
   */
  private async fetchPage(
    walk: OpenWalk,
    cursor: string | null,
    { deepWalk, requestsLeft }: WalkPolicy,
  ): Promise<{ walk: OpenWalk; pages: RecordedPage[] }> {
    const { gate, state } = this.deps;
    const { responses } = await gate.during(
      { label: walk.id, deepWalk, ...(requestsLeft ? { requestsLeft } : {}) },
      () => this.requestListPage(walk, cursor),
    );
    const names = responses.flatMap((response) =>
      response.name !== undefined && response.operation === listOperation(walk.list)
        ? [response.name]
        : [],
    );
    if (names.length === 0) {
      return { walk, pages: [] };
    }
    const recorded = { ...walk, pages: [...walk.pages, ...names] };
    state.putOpenWalk(recorded);
    return { walk: recorded, pages: names.map((name) => this.loadPage(walk.list, name)) };
  }

  /** Closes a walk: applies the removals it proves, then records how it ended. */
  private close(walk: OpenWalk, pages: readonly RecordedPage[], forced?: WalkEnd): WalkEnd {
    const { paths, state, now } = this.deps;
    const followList = !isSaveList(walk.list);
    const view = viewWalk(pages, { followList });
    const reached = forced ?? walkEnd(view, { followList });
    if (!isSaveList(walk.list)) {
      // A follow list's read is recorded with its pair, once both were read whole.
      this.report.walks.push({ id: walk.id, ended: reached });
      state.dropOpenWalk(walk.id);
      return reached;
    }
    const list = walk.list;
    // The last page's time, so a walk closed again after a kill is recorded as it first was.
    const closedAt = pages.at(-1)?.fetchedAt ?? now().toISOString();
    const lastToTheEnd = readLedgerWalks(paths.root, list).findLast((record) =>
      reachedListEnd(walkEndOf(record.ended)),
    );
    // The two walks that confirm a removal below everything they showed are consecutive readings,
    // one after the other. A head read that reached the end while this walk was open is neither.
    const previous =
      lastToTheEnd && Date.parse(lastToTheEnd.closedAt) <= Date.parse(walk.startedAt)
        ? lastToTheEnd
        : undefined;
    const { end, removed, unconfirmed } = removalsAtClose({
      end: reached,
      view,
      startedAt: walk.startedAt,
      present: this.ledger
        .entries(list)
        .filter((entry) => entry.status === SaveStatus.Present)
        .map((entry) => ({
          tweetId: entry.tweetId,
          lastSeen: entry.lastSeen,
          rank: rankOf(list, entry),
        })),
      previous: previous && {
        startedAt: previous.startedAt,
        unconfirmed: previous.unconfirmed ?? [],
      },
    });
    this.report.walks.push({ id: walk.id, ended: end });
    for (const tweetId of removed) {
      const entry = this.ledger.get(list, tweetId);
      if (entry) {
        this.ledger.put(list, applyRemoval(entry, { at: closedAt, walk: walk.id }));
      }
    }
    this.report.removed[list] += removed.length;
    // The ledger is written before the walk is recorded as closed: a run killed between the two
    // closes the walk again, and a removal the walk already made stands as it is.
    this.flushLedger();
    recordClosedWalk(paths, list, {
      id: walk.id,
      kind: walk.kind,
      pages: walk.pages,
      ended: end,
      startedAt: walk.startedAt,
      closedAt,
      ...(unconfirmed.length > 0 ? { unconfirmed } : {}),
    });
    state.dropOpenWalk(walk.id);
    return end;
  }

  /**
   * Reads a walk on from where its pages leave it until it closes, its policy has no request
   * left for it, or its endpoint stops answering.
   */
  private async readWalk(opened: OpenWalk, policy: WalkPolicy): Promise<WalkResult> {
    const followList = !isSaveList(opened.list);
    const operation = listOperation(opened.list);
    const resumes = opened.kind === WalkKind.Full && !followList;
    let walk = opened;
    const pages = walk.pages.map((name) => this.loadPage(walk.list, name));
    const added = new Set<string>();
    const depth: HeadDepth = { knownStreak: 0, lowestSavedAt: undefined, pages: 0 };
    let unanswered = 0;
    let readPast = 0;
    // A save can be added back above the point where an earlier run left the re-read, so a walk
    // that goes on from there reads the head again first.
    let restartsReread = resumes && viewWalk(pages, { followList }).phase === WalkPhase.Reread;
    const closed = (forced?: WalkEnd): WalkResult => ({
      added: [...added],
      end: this.close(walk, pages, forced),
      validPages: pages.filter(isValidPage).map((page) => page.response),
    });
    /** Stops reading for now: a walk of a whole save list stays open for the next run. */
    const stopped = (): WalkResult =>
      resumes ? { added: [...added], end: undefined, validPages: [] } : closed(WalkEnd.Abandoned);

    for (;;) {
      const view = viewWalk(pages, { followList });
      if (isFinished(view.phase) || view.nextCursor === undefined) {
        return closed();
      }
      const turnsToReread =
        view.phase === WalkPhase.Descent && (policy.deepEnough?.(depth) ?? false);
      const cursor = ((): string | null | undefined => {
        if (restartsReread) {
          return null;
        }
        if (view.badStreak >= PAGE_TRIES) {
          // Reading on past a page that stays bad still collects saves, and proves nothing.
          const past = view.lastBad?.bottomCursor ?? null;
          const readsOn =
            !followList &&
            past !== null &&
            past !== view.lastBad?.requestCursor &&
            readPast < BAD_PAGES_READ_PAST;
          readPast += 1;
          return readsOn ? past : undefined;
        }
        return turnsToReread ? null : view.nextCursor;
      })();
      if (cursor === undefined) {
        return closed(WalkEnd.Abandoned);
      }
      const outOfRequests = (policy.requestsLeft?.() ?? 1) <= 0;
      if (outOfRequests || unanswered >= PAGE_TRIES || this.deps.gate.endpointStopped(operation)) {
        return stopped();
      }
      const inDescent = view.phase === WalkPhase.Descent && !turnsToReread;
      const fetched = await this.fetchPage(walk, cursor, policy);
      walk = fetched.walk;
      unanswered = fetched.pages.length === 0 ? unanswered + 1 : 0;
      restartsReread &&= fetched.pages.length === 0;
      for (const page of fetched.pages) {
        for (const id of this.sightPage(walk.list, page)) {
          added.add(id);
        }
        pages.push(page);
        if (inDescent && isValidPage(page)) {
          depth.pages += 1;
          if (page.items.length > 0) {
            // Judged by the whole walk: a bad answer to this cursor may have entered its saves.
            depth.knownStreak = page.items.some((item) => added.has(item.id))
              ? 0
              : depth.knownStreak + 1;
          }
          if (walk.list === LedgerList.Bookmarks && page.floor !== null) {
            depth.lowestSavedAt = bookmarkSavedAt(page.floor);
          }
        }
      }
      // The ledger is written when the walk closes or the run ends. A run killed before then
      // reads these pages into it again, since the state names them.
      this.checkStop();
    }
  }

  /**
   * Reads the head of a save list: down through three consecutive pages of saves the ledger
   * already holds, and for Bookmarks through the last month's saves, so a recent unbookmark
   * shows the next day.
   */
  private async headWalk(list: LedgerList): Promise<string[]> {
    const through = ((): Date | undefined => {
      switch (list) {
        case LedgerList.Bookmarks:
          return new Date(this.deps.now().getTime() - BOOKMARKS_HEAD_DAYS * DAY_MS);
        case LedgerList.Likes:
          return undefined;
      }
    })();
    const { added, end } = await this.readWalk(this.openWalk(list, WalkKind.Head), {
      deepEnough: (depth) => headIsDeepEnough(depth, through),
      deepWalk: false,
    });
    if (end === WalkEnd.Abandoned || end === WalkEnd.Stalled || end === WalkEnd.Gap) {
      this.unreadHeads.set(list, `the head of ${list} could not be read (${end})`);
    }
    this.report.added[list] += added.length;
    return added;
  }

  /** Walks a whole save list when its cadence says one is due, or goes on with the open one. */
  private async fullWalkIfDue(list: LedgerList, everyDays: number): Promise<void> {
    const { paths, now, state } = this.deps;
    // A head that can't be read now would only spend the walk's requests.
    if (
      this.unreadHeads.has(list) ||
      !fullWalkIsDue(paths, state.current, list, everyDays, now())
    ) {
      return;
    }
    const walk =
      state.current.openWalks.find((open) => open.list === list && open.kind === WalkKind.Full) ??
      this.openWalk(list, WalkKind.Full);
    const requestsLeft = ((): (() => number) | undefined => {
      switch (list) {
        case LedgerList.Bookmarks:
          return undefined;
        case LedgerList.Likes:
          return () =>
            LIKES_WALK_DAILY_REQUESTS -
            requestsInWindow(state.current.requests, now()).filter(
              (request) => request.purpose === walk.id,
            ).length;
      }
    })();
    const { added } = await this.readWalk(walk, {
      deepWalk: true,
      ...(requestsLeft ? { requestsLeft } : {}),
    });
    this.report.added[list] += added.length;
    this.updateIndex();
    await this.fillContexts(added);
  }

  /**
   * Reads who the account follows and who follows it, once a week. The pair is recorded only
   * when both lists were read to the end, so the index never mixes a new list with an old one.
   */
  private async followListsIfDue(): Promise<void> {
    const { paths, state, now } = this.deps;
    if (!followReadIsDue(paths, state.current, now())) {
      return;
    }
    const startedAt = now();
    const following = await this.readWalk(this.openWalk(FollowListName.Following, WalkKind.Full), {
      deepWalk: false,
    });
    const followers =
      following.end === WalkEnd.FollowListEnd
        ? await this.readWalk(this.openWalk(FollowListName.Followers, WalkKind.Full), {
            deepWalk: false,
          })
        : undefined;
    if (followers?.end !== WalkEnd.FollowListEnd) {
      state.noteAttempt(FOLLOWS_KEY, now());
      return;
    }
    recordFollowRead(paths, {
      id: walkId(FOLLOWS_KEY, startedAt),
      kind: WalkKind.Full,
      pages: [...following.validPages, ...followers.validPages],
      ended: WalkEnd.FollowListEnd,
      startedAt: startedAt.toISOString(),
      closedAt: now().toISOString(),
    });
    state.clearAttempt(FOLLOWS_KEY);
  }

  /**
   * Asks the embed endpoint about each removed save whose removal has no reason beside it. A
   * tweet still served was taken off the list by its owner; a tombstone or a "not found" says it
   * is gone from Twitter. The answer postdates the removal, which is what makes it count.
   */
  private async explainRemovals(): Promise<void> {
    const { embed, state, now } = this.deps;
    for (const list of SAVE_LISTS) {
      for (const entry of this.ledger.entries(list).filter(awaitsRemovalWhy)) {
        const key = `why:${list}:${entry.tweetId}`;
        if (embed.closed) {
          break;
        }
        if (isParked(state.current.attempts[key], now())) {
          continue;
        }
        const asked = await embed.ask(entry.tweetId);
        if (embed.lastRequested !== entry.tweetId) {
          // The known-tweet check closed the route before this one was asked for.
          break;
        }
        const why = ((): RemovalWhy | undefined => {
          switch (asked?.answer) {
            case EmbedAnswer.Tweet:
              return stillServedWhy(list);
            case EmbedAnswer.Tombstone:
            case EmbedAnswer.NotFound:
              return RemovalWhy.Gone;
            case EmbedAnswer.Unclear:
            case EmbedAnswer.Refusal:
            case undefined:
              return undefined;
          }
        })();
        if (why === undefined || !asked) {
          state.noteAttempt(key, now());
        } else {
          state.clearAttempt(key);
          this.ledger.put(list, applyRemovalWhy(entry, why));
          this.flushLedger();
        }
        this.checkStop();
      }
    }
  }

  /** Whether a planned request can be made now: not made already, not parked, its route open. */
  private canAsk(request: ContextRequest, threadPages: number): boolean {
    const { state, now, embed, gate } = this.deps;
    const key = requestKey(request);
    if (this.asked.has(key) || isParked(state.current.attempts[key], now())) {
      return false;
    }
    if (request.need === ContextNeed.Thread && threadPages >= THREAD_PAGES_PER_SAVE) {
      return false;
    }
    switch (request.route) {
      case ContextRoute.Embed:
        return !embed.closed;
      case ContextRoute.LoggedIn:
        return !gate.endpointStopped("TweetDetail");
    }
  }

  /** Sends one context request. Returns whether a request went out. */
  private async ask(request: ContextRequest): Promise<boolean> {
    const { gate, reader, embed } = this.deps;
    switch (request.route) {
      case ContextRoute.Embed: {
        const before = embed.requests;
        await embed.ask(request.tweetId);
        this.checkStop();
        return embed.requests > before && embed.lastRequested === request.tweetId;
      }
      case ContextRoute.LoggedIn: {
        const before = gate.sent;
        await gate.during({ label: request.tweetId }, async () => {
          try {
            await reader.captureTweetDetailPage({
              requestId: `sync-${request.tweetId}`,
              tweetId: request.tweetId,
              ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
            });
          } catch {
            // The index reads what arrived from the archive.
          }
        });
        this.checkStop();
        return gate.sent > before;
      }
    }
  }

  /**
   * Fills what the context of these tweets lacks, in rounds: one request for each tweet that
   * needs one, the index brought up to date once per batch, then the next request planned from
   * what the index holds. A request that was sent and left its gap open counts as a failed
   * attempt.
   */
  private async fillContexts(tweetIds: readonly string[]): Promise<void> {
    const { index, state, now } = this.deps;
    const facts = (id: string): TweetFacts | undefined => index.facts(id);
    const next = (id: string): ContextRequest | undefined =>
      planSave(id, facts).find((planned) => this.canAsk(planned, this.threadPages.get(id) ?? 0));
    let pending = tweetIds.filter((id) => next(id) !== undefined);
    for (let round = 0; round < REQUESTS_PER_SAVE && pending.length > 0; round += 1) {
      const again: string[] = [];
      for (const batch of chunk(pending, SAVES_PER_INDEX_UPDATE)) {
        const sent: Array<{ id: string; key: string }> = [];
        for (const id of batch) {
          const request = next(id);
          if (!request) {
            continue;
          }
          const key = requestKey(request);
          this.asked.add(key);
          if (request.need === ContextNeed.Thread) {
            this.threadPages.set(id, (this.threadPages.get(id) ?? 0) + 1);
          }
          if (await this.ask(request)) {
            sent.push({ id, key });
          }
        }
        if (sent.length > 0) {
          this.updateIndex();
        }
        for (const { id, key } of sent) {
          if (planSave(id, facts).some((planned) => requestKey(planned) === key)) {
            state.noteAttempt(key, now());
          } else {
            state.clearAttempt(key);
          }
        }
        again.push(...batch.filter((id) => next(id) !== undefined));
      }
      pending = again;
    }
  }
}
