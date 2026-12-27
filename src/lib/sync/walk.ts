import { partition } from "es-toolkit";
import { WalkEnd } from "./lists.js";
import { isValidPage, type RecordedPage } from "./list-page.js";

/**
 * Walks of a list, judged from their recorded pages alone. A walk reads a list from its head
 * downward, each page requested with the cursor of the page before, then reads the head again.
 * Whether a missing save counts as removed is decided here and nowhere else.
 */

export enum WalkPhase {
  /** Reading downward from the head. */
  Descent = "descent",
  /** Reading the head again, to catch a save added while the walk was further down. */
  Reread = "reread",
  /** The re-read finished: the walk is whole. */
  Closed = "closed",
  /** A cursor repeated. The walk can't continue and proves nothing. */
  Stalled = "stalled",
}

export type WalkView = {
  phase: WalkPhase;
  /**
   * The cursor the next page of the current phase is requested with: null for the head,
   * undefined when the phase takes no further page.
   */
  nextCursor: string | null | undefined;
  /** The descent reached the end of the list. */
  reachedEnd: boolean;
  /** A page was requested with a cursor other than the one its predecessor gave. */
  gap: boolean;
  /** Every member any page of the walk listed, coverage or not. */
  shown: ReadonlySet<string>;
  /** The lowest exact rank among the valid pages, where they give one. */
  floor: string | null;
  /** Consecutive bad answers to the cursor the walk is waiting on, counted up to the last page. */
  badStreak: number;
  /** The last bad answer in that streak, when it shows a cursor that continues past it. */
  lastBad: RecordedPage | undefined;
  validPages: number;
};

type Chain = {
  expected: string | null;
  /** Request cursors of the phase's valid pages, to tell a repeat. */
  asked: Set<string | null>;
  emptyBefore: boolean;
  ended: boolean;
  stalled: boolean;
};

function newChain(): Chain {
  return { expected: null, asked: new Set(), emptyBefore: false, ended: false, stalled: false };
}

/**
 * Advances a chain by one valid page. The list ends at a page with no next cursor, at a page with
 * no members that repeats the cursor it was requested with, or at the second of two consecutive
 * pages with no members; a follow list also ends at Twitter's terminal cursor. Any other cursor
 * seen before is a stall: the page still holds members, or it leads back up the list.
 */
function advance(chain: Chain, page: RecordedPage, followList: boolean): void {
  const requested = page.requestCursor ?? null;
  chain.asked.add(requested);
  const empty = page.items.length === 0;
  if (page.bottomCursor === null || (followList && page.terminalCursor)) {
    chain.ended = true;
  } else if (empty && page.bottomCursor === requested) {
    chain.ended = true;
  } else if (chain.asked.has(page.bottomCursor)) {
    chain.stalled = true;
  } else if (empty && chain.emptyBefore) {
    chain.ended = true;
  } else {
    chain.expected = page.bottomCursor;
  }
  chain.emptyBefore = empty;
}

function lower(a: string | null, b: string | null): string | null {
  if (a === null || b === null) {
    return a ?? b;
  }
  return BigInt(a) <= BigInt(b) ? a : b;
}

/**
 * Reads a walk's pages in the order they were fetched. `followList` walks have no head re-read:
 * they close when the descent reaches the end.
 */
export function viewWalk(
  pages: readonly RecordedPage[],
  options: { followList: boolean },
): WalkView {
  const shown = new Set<string>();
  // What a re-read page is compared with: the members of the descent's valid pages. A bad page's
  // members are sightings but settle nothing, and a re-read page that only repeats an earlier one
  // hasn't come back to what the descent covered.
  const alreadyShown = new Set<string>();
  const descent = newChain();
  let reread: Chain | undefined;
  let rereadDone = false;
  let gap = false;
  let floor: string | null = null;
  let badStreak = 0;
  let lastBad: RecordedPage | undefined;
  let validPages = 0;

  for (const page of pages) {
    const chain = reread ?? descent;
    const done = rereadDone || chain.stalled || (options.followList && descent.ended);
    if (done) {
      // Nothing is asked of a finished walk; a page recorded after it changes no judgment.
      continue;
    }
    // A request for the head once the descent has a valid page starts the re-read, or starts it
    // over when it had already gone below the head.
    const isBelowHead = !reread || reread.expected !== null;
    if (isBelowHead && !options.followList && page.requestCursor === null && validPages > 0) {
      reread = newChain();
    }
    const current = reread ?? descent;
    if (current.ended) {
      // The descent ended and this page isn't the head: it continues nothing.
      gap = true;
      continue;
    }
    if (page.requestCursor !== current.expected) {
      gap = true;
      if (page.requestCursor === undefined) {
        // It counts as a failed try, so a walk can't ask for the same page without end.
        badStreak += 1;
        lastBad = page;
        continue;
      }
      current.expected = page.requestCursor;
    }
    // The re-read is done at a valid page all of whose members the walk had shown already. A page
    // with no members says nothing about what lies below it, so the re-read goes on past it.
    const nothingNew =
      page.items.length > 0 && page.items.every((item) => alreadyShown.has(item.id));
    for (const item of page.items) {
      shown.add(item.id);
      if (!reread && isValidPage(page)) {
        alreadyShown.add(item.id);
      }
    }
    if (!isValidPage(page)) {
      badStreak = lastBad?.requestCursor === page.requestCursor ? badStreak + 1 : 1;
      lastBad = page;
      continue;
    }
    badStreak = 0;
    lastBad = undefined;
    validPages += 1;
    floor = lower(floor, page.floor);
    if (reread) {
      advance(reread, page, false);
      rereadDone = nothingNew || reread.ended;
    } else {
      advance(descent, page, options.followList);
    }
  }

  const chain = reread ?? descent;
  const phase = ((): WalkPhase => {
    if (chain.stalled) {
      return WalkPhase.Stalled;
    }
    if (rereadDone || (options.followList && descent.ended)) {
      return WalkPhase.Closed;
    }
    return reread || descent.ended ? WalkPhase.Reread : WalkPhase.Descent;
  })();
  const nextCursor = ((): string | null | undefined => {
    switch (phase) {
      case WalkPhase.Closed:
      case WalkPhase.Stalled:
        return undefined;
      case WalkPhase.Descent:
        return descent.expected;
      case WalkPhase.Reread:
        return reread ? reread.expected : null;
    }
  })();
  return {
    phase,
    nextCursor,
    reachedEnd: descent.ended,
    gap,
    shown,
    floor,
    badStreak,
    lastBad: badStreak > 0 ? lastBad : undefined,
    validPages,
  };
}

/** How a walk that takes no further page closed. */
export function walkEnd(view: WalkView, options: { followList: boolean }): WalkEnd {
  switch (view.phase) {
    case WalkPhase.Stalled:
      return WalkEnd.Stalled;
    case WalkPhase.Descent:
    case WalkPhase.Reread:
      return WalkEnd.Abandoned;
    case WalkPhase.Closed:
      if (view.gap) {
        return WalkEnd.Gap;
      }
      if (options.followList) {
        return WalkEnd.FollowListEnd;
      }
      return view.reachedEnd ? WalkEnd.ListEnd : WalkEnd.Depth;
  }
}

/** Whether a walk that closed this way read its list from the head without a gap. */
export function provesAbsence(end: WalkEnd): boolean {
  switch (end) {
    case WalkEnd.ListEnd:
    case WalkEnd.CutShort:
    case WalkEnd.Depth:
      return true;
    case WalkEnd.Stalled:
    case WalkEnd.Gap:
    case WalkEnd.Abandoned:
    case WalkEnd.FollowListEnd:
      return false;
  }
}

/** Whether a walk that closed this way read the whole list. */
function isCompleteEnd(end: WalkEnd): boolean {
  switch (end) {
    case WalkEnd.ListEnd:
      return true;
    case WalkEnd.CutShort:
    case WalkEnd.Depth:
    case WalkEnd.Stalled:
    case WalkEnd.Gap:
    case WalkEnd.Abandoned:
    case WalkEnd.FollowListEnd:
      return false;
  }
}

/** A save the ledger holds as present, as the removal rule reads it. */
export type RemovalCandidate = {
  tweetId: string;
  lastSeen: string;
  /** The save's rank in its list; null when the ledger has none for it. */
  rank: string | null;
};

export type Removals = {
  /** How the walk is recorded: `end`, or cut short when too many saves lie below what it showed. */
  end: WalkEnd;
  /** Saves the walk proves gone from the list. */
  removed: string[];
  /** Saves a complete walk missed below everything it showed: removed if the next one agrees. */
  unconfirmed: string[];
};

/**
 * The most saves two walks may remove from below everything they showed. Twitter may end a long
 * list at the same depth every time, and two walks cut short there agree and are both wrong.
 */
const MAX_REMOVED_BELOW_FLOOR = 100;

/**
 * The saves a closed walk removes. A save is removed only when the walk read from the head
 * without a gap and re-read the head, the save is on none of its pages, and its last sighting
 * predates the walk. Given that, a save that ranked at or above the lowest save the walk showed is
 * removed, however many there are. One that ranked below everything shown is removed only when
 * the walk read the whole list and the walk to the list's end before it missed the save too, with
 * no sighting since, because a list that ends early looks the same as one that has lost its
 * oldest saves. When more
 * than `MAX_REMOVED_BELOW_FLOOR` saves are missing below everything shown, the list was cut short:
 * none of them is removed or held for the next walk.
 */
export function removalsAtClose(input: {
  end: WalkEnd;
  view: WalkView;
  startedAt: string;
  present: Iterable<RemovalCandidate>;
  /** The walk to this list's end that closed before this one, if any. */
  previous: { startedAt: string; unconfirmed: readonly string[] } | undefined;
}): Removals {
  if (!provesAbsence(input.end)) {
    return { end: input.end, removed: [], unconfirmed: [] };
  }
  const floor = input.view.floor === null ? null : BigInt(input.view.floor);
  const started = Date.parse(input.startedAt);
  const notShown = [...input.present].filter((entry) => !input.view.shown.has(entry.tweetId));
  const [aboveFloor, belowFloor] = partition(
    notShown,
    (entry) => floor !== null && entry.rank !== null && BigInt(entry.rank) >= floor,
  );
  const isMissing = (entry: RemovalCandidate): boolean => Date.parse(entry.lastSeen) < started;
  const above = aboveFloor.filter(isMissing).map((entry) => entry.tweetId);
  if (!isCompleteEnd(input.end)) {
    return { end: input.end, removed: above, unconfirmed: [] };
  }
  // Counted whole: a save another walk showed meanwhile says the list goes on down there too.
  if (belowFloor.length > MAX_REMOVED_BELOW_FLOOR) {
    return { end: WalkEnd.CutShort, removed: above, unconfirmed: [] };
  }
  // A save seen since the previous walk began was on the list then: that walk's miss is void.
  const { previous } = input;
  const missedBefore = new Set(previous?.unconfirmed);
  const [confirmed, unconfirmed] = partition(
    belowFloor.filter(isMissing),
    (entry) =>
      previous !== undefined &&
      missedBefore.has(entry.tweetId) &&
      Date.parse(entry.lastSeen) < Date.parse(previous.startedAt),
  );
  return {
    end: input.end,
    removed: [...above, ...confirmed.map((entry) => entry.tweetId)],
    unconfirmed: unconfirmed.map((entry) => entry.tweetId),
  };
}

/** How deep a head walk reads before it turns to the re-read. */
export type HeadDepth = {
  /** Consecutive pages of saves the ledger already held, counted up to the last valid page. */
  knownStreak: number;
  /** The save time of the lowest save read so far, for a list whose ranks are save times. */
  lowestSavedAt: Date | undefined;
  /** Valid pages the descent has read. */
  pages: number;
};

const HEAD_KNOWN_PAGES = 3;
/** A head walk reads no deeper than this; the walk of the whole list covers what lies below. */
const HEAD_MAX_PAGES = 100;

/**
 * Whether a head walk has read deep enough: three consecutive pages of saves the ledger already
 * holds, since an unknown save can sit beneath known ones, and, when `through` is given, past
 * every save made since then.
 */
export function headIsDeepEnough(depth: HeadDepth, through: Date | undefined): boolean {
  if (depth.pages >= HEAD_MAX_PAGES) {
    return true;
  }
  if (depth.knownStreak < HEAD_KNOWN_PAGES) {
    return false;
  }
  return (
    through === undefined || (depth.lowestSavedAt !== undefined && depth.lowestSavedAt < through)
  );
}

/** A bookmark's save time: its rank shifted right 20 bits is Unix milliseconds. */
export function bookmarkSavedAt(rank: string): Date {
  return new Date(Number(BigInt(rank) >> 20n));
}
