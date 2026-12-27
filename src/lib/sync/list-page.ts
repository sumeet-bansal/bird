import { z } from "zod";
import { TimelineEntrySchema, type TimelineInstruction } from "../graphql-schemas.js";
import type { ArchivedResponse } from "../response-archive.js";
import { LedgerList } from "../store/ledger-schema.js";
import { BookmarksResponseSchema, LikesResponseSchema } from "../timeline-response-schemas.js";
import { FollowListResponseSchema, RestUserListResponseSchema } from "../users-schemas.js";
import { FollowListName, type WalkedList } from "./lists.js";

/**
 * One page of a list as its archive record shows it: the cursor it was requested with, whether it
 * counts as coverage, the members it lists and the cursor that continues it. Walks are judged
 * from these alone, so the fetcher and the removal rule share one definition of a valid page.
 */

/** Why a page isn't coverage. Its members are still read where the body shows them. */
export enum PageProblem {
  /** The record isn't a request for this list, or its variables can't be read. */
  UnreadableRequest = "unreadable request",
  HttpStatus = "http status",
  NotJson = "not json",
  NoTimeline = "no timeline",
  GraphqlErrors = "graphql errors",
  /** An entry that fits no known shape, so a member may be hidden in it. */
  SkippedEntry = "skipped entry",
}

type PageItem = {
  id: string;
  /** The entry's sort index as Twitter sent it. */
  sortIndex: string | null;
  /**
   * The item's rank in the list as far as the page tells: a larger number ranks higher, and the
   * item ranks at this number or above it. Null when the page gives none.
   */
  rank: string | null;
};

export type RecordedPage = {
  /** The archive record's name. */
  response: string;
  fetchedAt: string;
  /** The cursor the page was requested with: null for the head, undefined when unreadable. */
  requestCursor: string | null | undefined;
  problem: PageProblem | undefined;
  /** The members the page lists, in list order. */
  items: PageItem[];
  /** The exact rank of the lowest item, where the page gives one. */
  floor: string | null;
  bottomCursor: string | null;
  /** The bottom cursor is the one Twitter gives at the end of a follow list. */
  terminalCursor: boolean;
};

export function isValidPage(page: RecordedPage): boolean {
  return page.problem === undefined;
}

const DIGITS = /^\d+$/;
const RequestVariablesSchema = z.object({ cursor: z.string().nullish() }).loose();

type ListShape = {
  /** The operation its pages are archived under. */
  operation: string;
  /** How the paths of its requests end. */
  path: string;
  /** The cursor a request carries: null for the head. Throws when it can't be read. */
  requestCursor: (url: URL) => string | null;
  /** What a body lists; undefined when it isn't this list's shape. */
  entries: (body: unknown) => Entries | undefined;
  /** Whether a bottom cursor is the one Twitter gives at the end of the list. */
  isTerminal: (cursor: string) => boolean;
};

const graphqlCursor = (url: URL): string | null =>
  RequestVariablesSchema.parse(JSON.parse(url.searchParams.get("variables") ?? "")).cursor ?? null;

function shapeOf(list: WalkedList): ListShape {
  switch (list) {
    case LedgerList.Likes:
      return {
        operation: "Likes",
        path: "/Likes",
        requestCursor: graphqlCursor,
        entries: (body) =>
          timelineEntries(
            LikesResponseSchema.safeParse(body).data?.data?.user?.result?.timeline?.timeline
              ?.instructions,
            "tweet-",
          ),
        isTerminal: () => false,
      };
    case LedgerList.Bookmarks:
      return {
        operation: "Bookmarks",
        path: "/Bookmarks",
        requestCursor: graphqlCursor,
        entries: (body) =>
          timelineEntries(
            BookmarksResponseSchema.safeParse(body).data?.data?.bookmark_timeline_v2?.timeline
              ?.instructions,
            "tweet-",
          ),
        isTerminal: () => false,
      };
    case FollowListName.Following:
      return {
        operation: "Following",
        path: "/Following",
        requestCursor: graphqlCursor,
        entries: (body) =>
          timelineEntries(
            FollowListResponseSchema.safeParse(body).data?.data?.user?.result?.timeline?.timeline
              ?.instructions,
            "user-",
          ),
        isTerminal: (cursor) => cursor.startsWith("0|"),
      };
    case FollowListName.Followers:
      // Read from the v1.1 endpoint: the GraphQL one answers 404.
      return {
        operation: "list-json",
        path: "/followers/list.json",
        requestCursor: (url) => url.searchParams.get("cursor"),
        entries: restUserEntries,
        isTerminal: (cursor) => cursor === "0",
      };
  }
}

const BodySchema = z.record(z.string(), z.unknown());

/** Whether a body carries errors. Anything but an empty list counts, whatever its shape. */
function hasErrors(errors: unknown): boolean {
  return Array.isArray(errors) ? errors.length > 0 : errors !== undefined && errors !== null;
}

/** The operation a list's pages are archived under. */
export function listOperation(list: WalkedList): string {
  return shapeOf(list).operation;
}

function requestCursorOf(url: string, shape: ListShape): string | null | undefined {
  try {
    const parsed = new URL(url);
    return parsed.pathname.endsWith(shape.path) ? shape.requestCursor(parsed) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The number a Likes cursor carries: the rank of the like the cursor sits beside, the first like
 * of its page for a top cursor and the last for a bottom one. The cursor is base64 of a Thrift
 * struct whose field 7 is a struct holding the number as the decimal string in its field 2.
 * Null when the cursor has another shape.
 */
export function likeCursorRank(cursor: string): string | null {
  const bytes = Buffer.from(cursor, "base64url");
  const outer = thriftField(bytes, 0, 7, THRIFT_STRUCT);
  const inner = outer === undefined ? undefined : thriftField(bytes, outer, 2, THRIFT_STRING);
  if (inner === undefined || inner + 4 > bytes.length) {
    return null;
  }
  const length = bytes.readUInt32BE(inner);
  const text = bytes.subarray(inner + 4, inner + 4 + length).toString("latin1");
  return text.length === length && DIGITS.test(text) ? text : null;
}

const THRIFT_STRUCT = 0x0c;
const THRIFT_STRING = 0x0b;
const THRIFT_FIXED_WIDTHS = new Map([
  [0x02, 1],
  [0x03, 1],
  [0x04, 8],
  [0x06, 2],
  [0x08, 4],
  [0x0a, 8],
]);

/**
 * The offset of the value of field `id` with type `type` in the Thrift struct starting at
 * `start`, skipping the fields before it. Undefined when the struct ends, or holds a type this
 * reader doesn't know, before the field is found.
 */
function thriftField(bytes: Buffer, start: number, id: number, type: number): number | undefined {
  let offset = start;
  while (offset + 3 <= bytes.length) {
    const fieldType = bytes[offset];
    if (fieldType === undefined || fieldType === 0) {
      return undefined;
    }
    const fieldId = bytes.readUInt16BE(offset + 1);
    const value = offset + 3;
    if (fieldId === id && fieldType === type) {
      return value;
    }
    const width = THRIFT_FIXED_WIDTHS.get(fieldType);
    if (width !== undefined) {
      offset = value + width;
    } else if (fieldType === THRIFT_STRING && value + 4 <= bytes.length) {
      offset = value + 4 + bytes.readUInt32BE(value);
    } else {
      return undefined;
    }
  }
  return undefined;
}

type Entries = {
  items: Array<{ id: string; sortIndex: string | null }>;
  bottom: string | null;
  skipped: boolean;
};

const EntryIdSchema = z.object({ entryId: z.string() }).loose();

/**
 * What a timeline's instructions list, in order. A list page adds whole entries and nothing else,
 * so an instruction that replaces one or adds to a module makes the page unreadable as coverage;
 * the members it names still count as shown. Every page carries a cursor, an empty list's too: one
 * without any was cut off, and one without any entry is no timeline (undefined).
 */
function timelineEntries(
  instructions: TimelineInstruction[] | null | undefined,
  itemPrefix: string,
): Entries | undefined {
  const whole = (instructions ?? []).flatMap((instruction) => instruction.entries ?? []);
  const partial = (instructions ?? []).flatMap((instruction) => [
    ...(instruction.entry == null ? [] : [instruction.entry]),
    ...(instruction.moduleItems ?? []),
  ]);
  const raws = [...whole, ...partial];
  if (!instructions || raws.length === 0) {
    return undefined;
  }
  const entries: Entries = {
    items: [],
    bottom: null,
    skipped: partial.length > 0,
  };
  let hasCursor = false;
  for (const raw of raws) {
    const parsed = TimelineEntrySchema.safeParse(raw);
    const cursorType = parsed.data?.content?.cursorType;
    if (cursorType === "Top" || cursorType === "Bottom") {
      const cursor = parsed.data?.content?.value;
      hasCursor = true;
      if (!cursor) {
        entries.skipped = true;
      } else if (cursorType === "Bottom") {
        // Two different ways on leave open which one skips nothing.
        entries.skipped ||= entries.bottom !== null && entries.bottom !== cursor;
        entries.bottom = cursor;
      }
      continue;
    }
    const entryId = EntryIdSchema.safeParse(raw).data?.entryId ?? "";
    const id = entryId.startsWith(itemPrefix) ? entryId.slice(itemPrefix.length) : "";
    if (!parsed.success || !DIGITS.test(id)) {
      entries.skipped = true;
    }
    // An entry whose content can't be read still says which member it lists.
    if (DIGITS.test(id)) {
      const sortIndex = parsed.data?.sortIndex;
      entries.items.push({ id, sortIndex: sortIndex && DIGITS.test(sortIndex) ? sortIndex : null });
    }
  }
  entries.skipped ||= !hasCursor;
  return entries;
}

/** What a page of the v1.1 followers list holds. */
function restUserEntries(body: unknown): Entries | undefined {
  const page = RestUserListResponseSchema.safeParse(body).data;
  if (!page?.users) {
    return undefined;
  }
  const ids = page.users.map((user) => user.id_str ?? "");
  return {
    items: ids.filter((id) => DIGITS.test(id)).map((id) => ({ id, sortIndex: null })),
    bottom: page.next_cursor_str ?? null,
    skipped: !page.next_cursor_str || !ids.every((id) => DIGITS.test(id)),
  };
}

function rankItems(
  list: WalkedList,
  entries: Entries,
  requestCursor: string | null,
): { items: PageItem[]; floor: string | null } {
  switch (list) {
    case LedgerList.Bookmarks: {
      // A bookmark's sort index is its own rank: its save time in the high bits.
      const items = entries.items.map((item) => ({ ...item, rank: item.sortIndex }));
      return { items, floor: items.at(-1)?.rank ?? null };
    }
    case LedgerList.Likes: {
      // A like's sort index counts entries of one fetch and ranks nothing; the bottom cursor
      // carries the rank of the page's last like, a floor for every like on the page. That holds
      // only for a cursor that leads down from the one the page was requested with: a page that
      // repeats its cursor would give its likes the rank of the page above, too high.
      const bottom =
        entries.bottom === null || entries.skipped ? null : likeCursorRank(entries.bottom);
      const above = requestCursor === null ? null : likeCursorRank(requestCursor);
      const leadsDown = bottom !== null && (above === null || BigInt(bottom) < BigInt(above));
      const floor = leadsDown ? bottom : null;
      return {
        items: entries.items.map((item) => ({ ...item, rank: floor })),
        floor: entries.items.length > 0 ? floor : null,
      };
    }
    case FollowListName.Following:
    case FollowListName.Followers:
      return { items: entries.items.map((item) => ({ ...item, rank: null })), floor: null };
  }
}

/** Reads the archive record `name` as a page of `list`. */
export function readListPage(
  list: WalkedList,
  name: string,
  record: ArchivedResponse,
): RecordedPage {
  const shape = shapeOf(list);
  const requestCursor = requestCursorOf(record.url, shape);
  const base = {
    response: name,
    fetchedAt: record.archivedAt,
    requestCursor,
    items: [],
    floor: null,
    bottomCursor: null,
    terminalCursor: false,
  };
  if (requestCursor === undefined) {
    return { ...base, problem: PageProblem.UnreadableRequest };
  }
  const body = ((): { parsed: unknown } | undefined => {
    try {
      const parsed: unknown = JSON.parse(record.body);
      return { parsed };
    } catch {
      return undefined;
    }
  })();
  const failed = record.status === 200 ? undefined : PageProblem.HttpStatus;
  if (!body) {
    return { ...base, problem: failed ?? PageProblem.NotJson };
  }
  // The errors are judged on their own below: an odd one mustn't hide the members beside it.
  const data = BodySchema.safeParse(body.parsed).data;
  const entries = shape.entries({ ...data, errors: undefined });
  if (!entries) {
    return { ...base, problem: failed ?? PageProblem.NoTimeline };
  }
  const { items, floor } = rankItems(list, entries, requestCursor);
  // An error answer is no coverage either, but the members it lists were still seen.
  const problem = ((): PageProblem | undefined => {
    if (failed) {
      return failed;
    }
    if (hasErrors(data?.["errors"])) {
      return PageProblem.GraphqlErrors;
    }
    return entries.skipped ? PageProblem.SkippedEntry : undefined;
  })();
  return {
    ...base,
    problem,
    items,
    floor,
    bottomCursor: entries.bottom,
    terminalCursor: entries.bottom !== null && shape.isTerminal(entries.bottom),
  };
}
