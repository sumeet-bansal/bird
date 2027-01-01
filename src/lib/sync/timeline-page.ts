import { compact } from "es-toolkit";
import type { TimelineInstruction } from "../graphql-schemas.js";
import type { ArchivedResponse } from "../response-archive.js";
import { extractCursorFromInstructions, topLevelTweetIds } from "../timeline-instructions.js";
import { HomeTimelineResponseSchema } from "../timeline-response-schemas.js";

/** One page of a home timeline, read back from its archive record. Pure. */

export type TimelinePage =
  | {
      ok: true;
      instructions: TimelineInstruction[];
      /** The tweet each top-level entry stands for, in order, ads left out. */
      topLevel: string[];
      nextCursor: string | undefined;
    }
  | { ok: false; cause: string };

const MAX_CAUSE_LENGTH = 300;

function parseJson(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return undefined;
  }
}

/** What an answer that isn't a page says went wrong: its status, and Twitter's words for it. */
export function readTimelinePage(record: Pick<ArchivedResponse, "status" | "body">): TimelinePage {
  const body = HomeTimelineResponseSchema.safeParse(parseJson(record.body)).data;
  const messages = compact((body?.errors ?? []).map((error) => error.message))
    .join(", ")
    .replaceAll(/\s+/g, " ")
    .slice(0, MAX_CAUSE_LENGTH);
  if (record.status !== 200) {
    return { ok: false, cause: compact([`HTTP ${record.status}`, messages]).join(": ") };
  }
  if (body?.errors && body.errors.length > 0) {
    return { ok: false, cause: messages || "an error with no message" };
  }
  const instructions = body?.data?.home?.home_timeline_urt?.instructions;
  if (!instructions) {
    return { ok: false, cause: "the answer held no timeline" };
  }
  return {
    ok: true,
    instructions,
    topLevel: topLevelTweetIds(instructions),
    nextCursor: extractCursorFromInstructions(instructions),
  };
}

/** Tweet ids grow with time, so the newest is the highest. Undefined for no ids. */
export function newestTweet(ids: readonly string[]): string | undefined {
  return ids.toSorted(byAge).at(-1);
}

function oldestTweet(ids: readonly string[]): string | undefined {
  return ids.toSorted(byAge).at(0);
}

function byAge(left: string, right: string): number {
  const difference = BigInt(left) - BigInt(right);
  return difference < 0n ? -1 : difference > 0n ? 1 : 0;
}

/**
 * What a read of Following missed since the last one: the page runs newest to oldest, so when the
 * oldest tweet read is newer than the newest the last read showed, the tweets between them were
 * seen by neither. Undefined when the two reads meet, or there is no last read to compare with.
 */
export function missedBetween(
  newestBefore: string | undefined,
  read: readonly string[],
): { after: string; before: string } | undefined {
  const oldest = oldestTweet(read);
  return newestBefore !== undefined && oldest !== undefined && byAge(oldest, newestBefore) > 0
    ? { after: newestBefore, before: oldest }
    : undefined;
}
