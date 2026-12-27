import { describe, expect, it } from "bun:test";
import { LedgerList } from "../src/lib/store/ledger-schema.js";
import { PageProblem, type RecordedPage } from "../src/lib/sync/list-page.js";
import { FollowListName, WalkEnd } from "../src/lib/sync/lists.js";
import {
  headIsDeepEnough,
  type RemovalCandidate,
  removalsAtClose,
  viewWalk,
  walkEnd,
  WalkPhase,
} from "../src/lib/sync/walk.js";
import { bookmarkRank, recorded, tid } from "./sync-fixtures.js";

const LIST = LedgerList.Bookmarks;
const STARTED = "2026-03-01T12:00:00.000Z";
const EARLIER = "2026-02-22T12:00:00.000Z";
const BEFORE = "2026-02-20T08:00:00.000Z";

/** Ranks fall with the id: tweet 1 is the newest save. */
const rank = (n: number): string => bookmarkRank("2026-02-01T00:00:00.000Z", 1000 - n);

type Spec = Parameters<typeof recorded>[3];

let counter = 0;
function page(cursor: string | null, ids: number[], bottom: string | null, more: Spec = {}) {
  counter += 1;
  return recorded(LIST, `page-${counter}`, cursor, {
    ids: ids.map(tid),
    sortIndexes: ids.map(rank),
    bottom,
    ...more,
  });
}

/** Saves 1 to `count` as the ledger held them before the walk. */
function held(count: number, overrides: Record<number, Partial<RemovalCandidate>> = {}) {
  return Array.from({ length: count }, (_, index): RemovalCandidate => {
    const n = index + 1;
    return { tweetId: tid(n), lastSeen: BEFORE, rank: rank(n), ...overrides[n] };
  });
}

/** `unconfirmed`: what a walk that began at `EARLIER` left for this one to confirm. */
function close(pages: RecordedPage[], present: RemovalCandidate[], unconfirmed: string[] = []) {
  const view = viewWalk(pages, { followList: false });
  const end = walkEnd(view, { followList: false });
  return {
    view,
    ...removalsAtClose({
      end,
      view,
      startedAt: STARTED,
      present,
      previous: { startedAt: EARLIER, unconfirmed },
    }),
  };
}

describe("a walk judged from its pages", () => {
  it("goes on with a re-read whose page only repeats an earlier re-read page", () => {
    const pages = [page(null, [3, 4], null), page(null, [1, 2], "c1"), page("c1", [1, 2], "c2")];
    const view = viewWalk(pages, { followList: false });
    expect(view.phase).toBe(WalkPhase.Reread);
    expect(view.nextCursor).toBe("c2");
    expect(viewWalk([...pages, page("c2", [3, 4], "c3")], { followList: false }).phase).toBe(
      WalkPhase.Closed,
    );
  });

  it("starts the re-read over when the head is requested again partway through it", () => {
    const pages = [
      page(null, [3, 4], null),
      page(null, [1], "c1"),
      // The re-read stopped below the head; save 5 was added back above it since.
      page(null, [5, 1], "d1"),
    ];
    const view = viewWalk(pages, { followList: false });
    expect(view).toMatchObject({ phase: WalkPhase.Reread, nextCursor: "d1", gap: false });
    expect(view.shown.has(tid(5))).toBe(true);
    const done = viewWalk([...pages, page("d1", [3, 4], "d2")], { followList: false });
    expect(done).toMatchObject({ phase: WalkPhase.Closed, gap: false });
  });

  it("counts an answer whose request can't be read as a failed try", () => {
    const unreadable = {
      ...page(null, [], null),
      requestCursor: undefined,
      problem: PageProblem.UnreadableRequest,
    };
    const view = viewWalk([unreadable, unreadable, unreadable], { followList: false });
    expect(view.badStreak).toBe(3);
  });

  it("removes a save missing above the lowest save a walk to depth showed", () => {
    // Save 2 is gone; the walk reads two pages and re-reads the head.
    const walk = close(
      [page(null, [1, 3], "c1"), page("c1", [4, 5], "c2"), page(null, [1, 3], "c1")],
      held(8),
    );
    expect(walk.end).toBe(WalkEnd.Depth);
    expect(walk.removed).toEqual([tid(2)]);
    // Saves 6 to 8 rank below everything shown: a walk to depth says nothing about them.
    expect(walk.unconfirmed).toEqual([]);
  });

  it("proves nothing when a cursor repeats", () => {
    const walk = close([page(null, [1, 3], "c1"), page("c1", [4], "c1")], held(5));
    expect(walk.view.phase).toBe(WalkPhase.Stalled);
    expect(walk.end).toBe(WalkEnd.Stalled);
    expect(walk.removed).toEqual([]);
    expect(walk.unconfirmed).toEqual([]);
  });

  it("proves nothing when a later page returns to an earlier cursor", () => {
    const walk = close(
      [page(null, [1], "c1"), page("c1", [3], "c2"), page("c2", [4], "c1")],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.Stalled);
    expect(walk.removed).toEqual([]);
  });

  it("lets a valid retry of the same cursor repair a bad page", () => {
    const walk = close(
      [
        page(null, [1, 3], "c1"),
        page("c1", [], null, { status: 503 }),
        page("c1", [4, 5], null),
        page(null, [1, 3], "c1"),
      ],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.ListEnd);
    expect(walk.view.gap).toBe(false);
    expect(walk.removed).toEqual([tid(2)]);
  });

  it("counts the bad answers to the cursor it waits on", () => {
    const view = viewWalk(
      [
        page(null, [1], "c1"),
        page("c1", [], null, { status: 503 }),
        page("c1", [], null, { status: 503 }),
      ],
      { followList: false },
    );
    expect(view.badStreak).toBe(2);
    expect(view.nextCursor).toBe("c1");
  });

  it("holds a save below an early end until a second complete walk misses it too", () => {
    // The list ends after save 3: saves 4 and 5 are either removed or hidden by an early end.
    const pages = () => [page(null, [1, 2], "c1"), page("c1", [3], null), page(null, [1, 2], "c1")];
    const first = close(pages(), held(5));
    expect(first.end).toBe(WalkEnd.ListEnd);
    expect(first.removed).toEqual([]);
    expect(first.unconfirmed).toEqual([tid(4), tid(5)]);

    const second = close(pages(), held(5), first.unconfirmed);
    expect(second.removed).toEqual([tid(4), tid(5)]);
    expect(second.unconfirmed).toEqual([]);
  });

  it("ends the list at a page with no saves that repeats the cursor it was requested with", () => {
    const walk = close(
      [
        page(null, [1, 3], "c1"),
        page("c1", [4], "c2"),
        page("c2", [], "c2"),
        page(null, [1, 3], "c1"),
      ],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.ListEnd);
    expect(walk.removed).toEqual([tid(2)]);
    expect(walk.unconfirmed).toEqual([tid(5)]);
  });

  it("takes an empty page that leads back to an earlier cursor as a stall", () => {
    const walk = close(
      [page(null, [1], "c1"), page("c1", [3], "c2"), page("c2", [], "c1")],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.Stalled);
    expect(walk.removed).toEqual([]);
  });

  it("removes nothing below a list cut short twice at one depth, and still removes above it", () => {
    // Twitter ends a list of 3,000 saves after save 4, both times; save 2 is truly gone.
    const pages = () => [
      page(null, [1, 3], "c1"),
      page("c1", [4], "c2"),
      page("c2", [], "c2"),
      page(null, [1, 3], "c1"),
    ];
    const first = close(pages(), held(3000));
    expect(first.end).toBe(WalkEnd.CutShort);
    expect(first.removed).toEqual([tid(2)]);
    expect(first.unconfirmed).toEqual([]);

    const second = close(
      pages(),
      held(3000).filter((save) => save.tweetId !== tid(2)),
      first.unconfirmed,
    );
    expect(second.end).toBe(WalkEnd.CutShort);
    expect(second.removed).toEqual([]);
    expect(second.unconfirmed).toEqual([]);
  });

  it.each([
    [100, WalkEnd.ListEnd, 100],
    [101, WalkEnd.CutShort, 0],
  ])("two walks that miss %i saves below what they show", (below, end, removed) => {
    const pages = () => [page(null, [1], "c1"), page("c1", [], "c1"), page(null, [1], "c1")];
    const saves = held(1 + below);
    const first = close(pages(), saves);
    const second = close(pages(), saves, first.unconfirmed);
    expect([first.end, second.end]).toEqual([end, end]);
    expect(first.removed).toEqual([]);
    expect(second.removed).toHaveLength(removed);
  });

  it("starts the count again when a save was seen between two walks that missed it", () => {
    const pages = [page(null, [1], "c1"), page("c1", [], "c1"), page(null, [1], "c1")];
    const seenBetween = held(2, { 2: { lastSeen: "2026-02-24T08:00:00.000Z" } });
    const walk = close(pages, seenBetween, [tid(2)]);
    expect(walk.removed).toEqual([]);
    expect(walk.unconfirmed).toEqual([tid(2)]);
  });

  it("reads the head again past a page with no saves, to a save added below it", () => {
    const pages = [page(null, [1, 3], "c1"), page("c1", [4], null), page(null, [], "d1")];
    expect(viewWalk(pages, { followList: false })).toMatchObject({
      phase: WalkPhase.Reread,
      nextCursor: "d1",
    });
    const walk = close([...pages, page("d1", [2, 1], "d2"), page("d2", [1, 3], "d3")], held(4));
    expect(walk.end).toBe(WalkEnd.ListEnd);
    expect(walk.removed).toEqual([]);
  });

  it("counts a save another walk showed meanwhile among those below a list cut short", () => {
    const pages = [page(null, [1], "c1"), page("c1", [], "c1"), page(null, [1], "c1")];
    const seen = { lastSeen: "2026-03-02T08:00:00.000Z" };
    const walk = close(pages, held(102, { 50: seen }), [tid(2)]);
    expect(walk.end).toBe(WalkEnd.CutShort);
    expect(walk.removed).toEqual([]);
  });

  it("removes the oldest save only on the second complete walk that misses it", () => {
    const pages = () => [
      page(null, [1, 2], "c1"),
      page("c1", [3, 4], null),
      page(null, [1, 2], "c1"),
    ];
    const first = close(pages(), held(5));
    expect(first.removed).toEqual([]);
    expect(first.unconfirmed).toEqual([tid(5)]);
    expect(close(pages(), held(5), first.unconfirmed).removed).toEqual([tid(5)]);
  });

  it("keeps a save that a walk to depth missed below its floor out of both lists", () => {
    const walk = close([page(null, [1, 2], "c1"), page(null, [1, 2], "c1")], held(5), [tid(5)]);
    expect(walk.end).toBe(WalkEnd.Depth);
    expect(walk.removed).toEqual([]);
    expect(walk.unconfirmed).toEqual([]);
  });

  it("keeps a save re-added while the walk was further down", () => {
    // Save 3 is unsaved and saved again mid-walk: it left its old place and sits at the head.
    const walk = close(
      [
        page(null, [1, 2], "c1"),
        page("c1", [4, 5], null),
        page(null, [3, 1], "h1"),
        page("h1", [2, 4], "h2"),
      ],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.ListEnd);
    expect(walk.removed).toEqual([]);
  });

  it("goes on re-reading the head until a whole page shows nothing new", () => {
    const view = viewWalk(
      [page(null, [1, 2], "c1"), page("c1", [4], null), page(null, [3, 1], "h1")],
      {
        followList: false,
      },
    );
    expect(view.phase).toBe(WalkPhase.Reread);
    expect(view.nextCursor).toBe("h1");
  });

  it("is not closed until the head is re-read", () => {
    const walk = close([page(null, [1, 3], "c1"), page("c1", [4], null)], held(4));
    expect(walk.view.phase).toBe(WalkPhase.Reread);
    expect(walk.view.nextCursor).toBeNull();
    expect(walk.end).toBe(WalkEnd.Abandoned);
    expect(walk.removed).toEqual([]);
  });

  it.each([
    ["GraphQL errors beside its entries", { errors: [{ message: "invented partial failure" }] }],
    ["an entry no schema recognizes", { brokenEntry: true }],
  ])("takes a page with %s as sightings, not as coverage", (_name, fault) => {
    const partial = page("c1", [3], "c2", fault);
    expect(partial.problem).toBeDefined();
    expect(partial.items.map((item) => item.id)).toEqual([tid(3)]);

    // Save 4 may sit in the part of the page that couldn't be read.
    const view = viewWalk([page(null, [1, 2], "c1"), partial], { followList: false });
    expect(view.shown.has(tid(3))).toBe(true);
    expect(view.badStreak).toBe(1);
    expect(view.nextCursor).toBe("c1");
  });

  it("proves nothing after reading on past a page that stayed bad", () => {
    const fault = { errors: [{ message: "invented partial failure" }] };
    const walk = close(
      [
        page(null, [1, 2], "c1"),
        page("c1", [3], "c2", fault),
        page("c1", [3], "c2", fault),
        page("c1", [3], "c2", fault),
        page("c2", [5], null),
        page(null, [1, 2], "c1"),
      ],
      held(5),
    );
    expect(walk.view.gap).toBe(true);
    expect(walk.end).toBe(WalkEnd.Gap);
    expect(walk.removed).toEqual([]);
    expect(walk.unconfirmed).toEqual([]);
  });

  it("proves nothing when a page was requested with a cursor its predecessor didn't give", () => {
    const walk = close(
      [page(null, [1], "c1"), page("elsewhere", [5], null), page(null, [1], "c1")],
      held(5),
    );
    expect(walk.end).toBe(WalkEnd.Gap);
    expect(walk.removed).toEqual([]);
  });

  it("proves nothing from a page whose request can't be read", () => {
    const unreadable: RecordedPage = {
      ...page("c1", [3], null),
      requestCursor: undefined,
      problem: PageProblem.UnreadableRequest,
    };
    const view = viewWalk([page(null, [1], "c1"), unreadable], { followList: false });
    expect(view.gap).toBe(true);
  });

  it("keeps a save sighted after the walk began", () => {
    const walk = close(
      [page(null, [1, 3], "c1"), page(null, [1, 3], "c1")],
      held(3, { 2: { lastSeen: "2026-03-01T12:00:05.000Z" } }),
    );
    expect(walk.end).toBe(WalkEnd.Depth);
    expect(walk.removed).toEqual([]);
  });

  it("removes a save without a rank only by two complete walks", () => {
    const pages = () => [page(null, [1, 3], null), page(null, [1, 3], null)];
    const first = close(pages(), held(3, { 2: { rank: null } }));
    expect(first.removed).toEqual([]);
    expect(first.unconfirmed).toEqual([tid(2)]);
    expect(close(pages(), held(3, { 2: { rank: null } }), [tid(2)]).removed).toEqual([tid(2)]);
  });

  it("ends at the second of two consecutive empty pages with different cursors", () => {
    const view = viewWalk([page(null, [1], "c1"), page("c1", [], "c2"), page("c2", [], "c3")], {
      followList: false,
    });
    expect(view.reachedEnd).toBe(true);
    expect(view.phase).toBe(WalkPhase.Reread);
  });

  it("puts no limit on how many saves one walk removes", () => {
    const pages = [page(null, [1, 400], null), page(null, [1, 400], null)];
    expect(close(pages, held(400)).removed).toHaveLength(398);
  });
});

describe("a follow list read", () => {
  const follow = (cursor: string | null, ids: number[], bottom: string | null) =>
    recorded(FollowListName.Following, `follow-${cursor}`, cursor, { ids: ids.map(tid), bottom });

  it("closes at Twitter's terminal cursor, with no head re-read", () => {
    const view = viewWalk([follow(null, [1, 2], "1|9"), follow("1|9", [3], "0|9")], {
      followList: true,
    });
    expect(view.phase).toBe(WalkPhase.Closed);
    expect(walkEnd(view, { followList: true })).toBe(WalkEnd.FollowListEnd);
  });

  it("reads on past an empty page that isn't the terminal one", () => {
    const view = viewWalk([follow(null, [1, 2], "1|9"), follow("1|9", [], "1|7")], {
      followList: true,
    });
    expect(view).toMatchObject({ phase: WalkPhase.Descent, nextCursor: "1|7" });
  });

  it("is not whole while a page is still due", () => {
    const view = viewWalk([follow(null, [1, 2], "1|9")], { followList: true });
    expect(walkEnd(view, { followList: true })).toBe(WalkEnd.Abandoned);
  });
});

describe("how deep a head read goes", () => {
  const through = new Date("2026-02-01T00:00:00.000Z");

  it.each([
    ["two known pages", { knownStreak: 2, lowestSavedAt: undefined, pages: 2 }, undefined, false],
    ["three known pages", { knownStreak: 3, lowestSavedAt: undefined, pages: 3 }, undefined, true],
    [
      "three known pages, still inside the month",
      { knownStreak: 3, lowestSavedAt: new Date("2026-02-10T00:00:00.000Z"), pages: 3 },
      through,
      false,
    ],
    [
      "three known pages, past the month",
      { knownStreak: 5, lowestSavedAt: new Date("2026-01-20T00:00:00.000Z"), pages: 6 },
      through,
      true,
    ],
    [
      "a list of unknown saves, at the page limit",
      { knownStreak: 0, lowestSavedAt: undefined, pages: 100 },
      undefined,
      true,
    ],
  ])("%s", (_name, depth, month, expected) => {
    expect(headIsDeepEnough(depth, month)).toBe(expected);
  });
});
