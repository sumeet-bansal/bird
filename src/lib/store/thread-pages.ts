import { z } from "zod";
import { validate } from "../decode.js";
import {
  type TimelineInstruction,
  type TimelineModuleItem,
  TimelineModuleItemSchema,
} from "../graphql-schemas.js";
import { TweetDetailResponseSchema } from "../twitter-client-tweet-detail.js";
import type { ArchivedRecord } from "./archive-files.js";

/**
 * Where an author's thread goes on. A TweetDetail response lists each run of replies below its
 * tweet as a conversation module and ends a run it cut short with a "show more" cursor; asking for
 * the same tweet with that cursor answers with the module's next items.
 */

/** One conversation module as one response lists it. */
type ThreadModule = {
  /** The tweets the response lists in the module, in order. */
  tweetIds: string[];
  /** Where the module goes on; absent when the response lists it to its end. */
  showMore?: string;
};

/** What one TweetDetail response says of the modules below its tweet. */
export type ThreadPage = {
  /** The cursor the response answers: null for a conversation's first page. */
  requestCursor: string | null;
  /** The body carries a timeline and no error, so the request needs no repeat. */
  answered: boolean;
  modules: ThreadModule[];
};

const RequestVariablesSchema = z.object({ cursor: z.string().nullish() }).loose();

function requestCursorOf(url: URL): string | null {
  const variables = RequestVariablesSchema.safeParse(
    JSON.parse(url.searchParams.get("variables") ?? "{}"),
  );
  return variables.success ? (variables.data.cursor ?? null) : null;
}

const CursorItemSchema = z.object({ cursorType: z.literal("ShowMore"), value: z.string().min(1) });

/** `conversationthread-<id>-tweet-<id>` or `conversationthread-<id>-cursor-showmore-<…>`. */
const MODULE_ITEM = /^(conversationthread-\d+)-(?:tweet-(\d+)$|cursor-showmore-)/;

function showMoreOf(item: TimelineModuleItem): string | undefined {
  const content = item.item?.itemContent ?? item.itemContent ?? item.content?.itemContent;
  const cursor = CursorItemSchema.safeParse(content);
  return cursor.success ? cursor.data.value : undefined;
}

/** A first page lists a module as an entry with items; a later page as items added to it. */
function moduleItemsOf(instructions: readonly TimelineInstruction[]): TimelineModuleItem[] {
  const EntryItemsSchema = z.object({ content: z.object({ items: z.array(z.unknown()) }) });
  const raw = instructions.flatMap((instruction) => [
    ...(instruction.entries ?? []).flatMap((entry) => {
      const items = EntryItemsSchema.safeParse(entry);
      return items.success ? items.data.content.items : [];
    }),
    ...(instruction.moduleItems ?? []),
  ]);
  return raw.flatMap((item) => {
    const parsed = TimelineModuleItemSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  });
}

/** Reads a TweetDetail response's conversation modules; undefined when its body can't be read. */
export function readThreadPage(record: ArchivedRecord): ThreadPage | undefined {
  try {
    const decoded = validate(TweetDetailResponseSchema, JSON.parse(record.body));
    if (!decoded.success) {
      return undefined;
    }
    const instructions =
      decoded.data.data?.threaded_conversation_with_injections_v2?.instructions ?? undefined;
    const modules = new Map<string, ThreadModule>();
    for (const item of moduleItemsOf(instructions ?? [])) {
      const [, moduleId, tweetId] = MODULE_ITEM.exec(item.entryId ?? "") ?? [];
      if (moduleId === undefined) {
        continue;
      }
      const module = modules.get(moduleId) ?? { tweetIds: [] };
      const showMore = tweetId === undefined ? showMoreOf(item) : undefined;
      modules.set(moduleId, {
        ...module,
        tweetIds: tweetId === undefined ? module.tweetIds : [...module.tweetIds, tweetId],
        ...(showMore === undefined ? {} : { showMore }),
      });
    }
    return {
      requestCursor: requestCursorOf(record.url),
      answered: instructions !== undefined && (decoded.data.errors ?? []).length === 0,
      modules: [...modules.values()],
    };
  } catch {
    return undefined;
  }
}

/** What the index holds of a tweet, as far as following a thread reads it. */
export type ThreadTweets = {
  authorOf: (tweetId: string) => string | undefined;
  parentOf: (tweetId: string) => string | undefined;
  /** Whether a stored tweet by `authorId` replies to `tweetId`. */
  hasReplyBy: (tweetId: string, authorId: string) => boolean;
};

/**
 * The cursor that continues `tweetId`'s own thread by `authorId`, from its responses newest first,
 * or null when the stored pages reach the thread's end. Only a module of the author's tweets alone
 * counts, since after another person's reply the cursor leads into their branch. A cursor is done
 * with once a stored page answers it, or once the store holds the author's next tweet.
 */
export function threadCursor(
  tweetId: string,
  authorId: string,
  pages: readonly ThreadPage[],
  tweets: ThreadTweets,
): string | null {
  const answered = new Set(
    pages.flatMap((page) =>
      page.answered && page.requestCursor !== null ? [page.requestCursor] : [],
    ),
  );
  for (const page of pages) {
    for (const module of page.modules) {
      const [first] = module.tweetIds;
      const last = module.tweetIds.at(-1);
      if (module.showMore === undefined || first === undefined || last === undefined) {
        continue;
      }
      const above = tweets.parentOf(first);
      // A later page picks the thread up below a tweet of the author's own.
      const continues =
        above === tweetId ||
        (page.requestCursor !== null && above !== undefined && tweets.authorOf(above) === authorId);
      if (
        continues &&
        module.tweetIds.every((id) => tweets.authorOf(id) === authorId) &&
        !answered.has(module.showMore) &&
        !tweets.hasReplyBy(last, authorId)
      ) {
        return module.showMore;
      }
    }
  }
  return null;
}
