import { LedgerList } from "../store/ledger-schema.js";

/** The lists a sync run walks, and the words a walk record ends with. */

export enum FollowListName {
  Following = "following",
  Followers = "followers",
}

export type WalkedList = LedgerList | FollowListName;

/** Bookmarks first: a run reads them before Likes. */
export const SAVE_LISTS: readonly LedgerList[] = [LedgerList.Bookmarks, LedgerList.Likes];

export function isSaveList(list: WalkedList): list is LedgerList {
  switch (list) {
    case LedgerList.Likes:
    case LedgerList.Bookmarks:
      return true;
    case FollowListName.Following:
    case FollowListName.Followers:
      return false;
  }
}

/** How a walk ended: the `ended` of its record. */
export enum WalkEnd {
  ListEnd = "reached the list's end; head re-read",
  Depth = "stopped at depth; head re-read",
  /**
   * The list ended above more saves than a walk may remove from below everything it showed, so it
   * may have been cut short there. The walk removes none of them.
   */
  CutShort = "cut short: ended above too many held saves to remove; head re-read",
  Stalled = "stalled on a repeated cursor; proves nothing",
  Gap = "read past a page that stayed bad; proves nothing",
  Abandoned = "interrupted before it closed; proves nothing",
  /** A follow list read to its end, which has no head re-read. */
  FollowListEnd = "reached the list's end",
}

const WALK_ENDS = new Map<string, WalkEnd>(Object.values(WalkEnd).map((end) => [end, end]));

/** The `ended` of a walk record as a known ending, or undefined for words this version doesn't write. */
export function walkEndOf(ended: string): WalkEnd | undefined {
  return WALK_ENDS.get(ended);
}

/** Whether a walk that closed this way read down to where Twitter ended the list. */
export function reachedListEnd(end: WalkEnd | undefined): boolean {
  switch (end) {
    case WalkEnd.ListEnd:
    case WalkEnd.CutShort:
      return true;
    case WalkEnd.Depth:
    case WalkEnd.Stalled:
    case WalkEnd.Gap:
    case WalkEnd.Abandoned:
    case WalkEnd.FollowListEnd:
    case undefined:
      return false;
  }
}

/** Why a save left its list, as far as the embed endpoint tells: the `why` of its removal. */
export enum RemovalWhy {
  Unliked = "still served, so unliked",
  Unbookmarked = "still served, so unbookmarked",
  Gone = "gone from Twitter",
}

/** The reason for a removed save whose tweet Twitter still serves: its owner took it off the list. */
export function stillServedWhy(list: LedgerList): RemovalWhy {
  switch (list) {
    case LedgerList.Likes:
      return RemovalWhy.Unliked;
    case LedgerList.Bookmarks:
      return RemovalWhy.Unbookmarked;
  }
}
