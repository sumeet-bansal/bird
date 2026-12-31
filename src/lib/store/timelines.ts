import { readFileSync } from "node:fs";
import path from "node:path";
import { z } from "zod";
import type { HomePage } from "../home-page.js";
import { appendJsonLine, isNotFound } from "./files.js";
import type { StorePaths } from "./location.js";

/**
 * The timelines: one record per read of a home page, in `timelines/<page>.jsonl`, oldest first.
 * They are an original: which responses make up one read is recorded nowhere else. Only `bird
 * sync timelines` writes them, under its lock. The files are kept whole; a read every five minutes
 * adds a few tens of megabytes a year.
 */

export enum ReadResult {
  Finished = "finished",
  Failed = "failed",
}

const TweetIdSchema = z.string().regex(/^\d+$/);

/** When the run that made the read started, which is what the page's next read is timed from. */
const StartedAtSchema = z.iso.datetime();

const FinishedReadSchema = z.object({
  result: z.literal(ReadResult.Finished),
  startedAt: StartedAtSchema,
  /** When the read finished, its last response archived. */
  at: z.iso.datetime(),
  /** The names of its archived responses, from the top of the page down. */
  responses: z.array(z.string().min(1)).min(1),
  /**
   * Following only: the stretch between this read and the last that neither shows. It lies
   * between the newest tweet of the last read and the oldest of this one.
   */
  missed: z.object({ after: TweetIdSchema, before: TweetIdSchema }).optional(),
});
export type FinishedRead = z.output<typeof FinishedReadSchema>;

const FailedReadSchema = z.object({
  result: z.literal(ReadResult.Failed),
  startedAt: StartedAtSchema,
  at: z.iso.datetime(),
  /** Why, in Twitter's own words where it gave any. */
  cause: z.string(),
  /** Whether Twitter answered any request of the read. */
  answered: z.boolean(),
});
export type FailedRead = z.output<typeof FailedReadSchema>;

const TimelineReadSchema = z.discriminatedUnion("result", [FinishedReadSchema, FailedReadSchema]);
export type TimelineRead = z.output<typeof TimelineReadSchema>;

function timelineFile(paths: StorePaths, page: HomePage): string {
  return path.join(paths.timelines, `${page}.jsonl`);
}

export function appendTimelineRead(paths: StorePaths, page: HomePage, read: TimelineRead): void {
  appendJsonLine(timelineFile(paths, page), TimelineReadSchema.parse(read));
}

/** Every read of `page` on record, oldest first. A line that can't be read costs only itself. */
export function readTimelineReads(paths: StorePaths, page: HomePage): TimelineRead[] {
  const text = ((): string => {
    try {
      return readFileSync(timelineFile(paths, page), "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return "";
      }
      throw error;
    }
  })();
  return text.split("\n").flatMap((line) => {
    try {
      return [TimelineReadSchema.parse(JSON.parse(line))];
    } catch {
      return [];
    }
  });
}

export function isFinished(read: TimelineRead): read is FinishedRead {
  return read.result === ReadResult.Finished;
}

export function lastFinishedRead(reads: readonly TimelineRead[]): FinishedRead | undefined {
  return reads.findLast(isFinished);
}

/** The last read Twitter answered, finished or failed: the one a page's next read is timed from. */
export function lastAnsweredRead(reads: readonly TimelineRead[]): TimelineRead | undefined {
  return reads.findLast((read) => isFinished(read) || read.answered);
}

export function lastFailedRead(reads: readonly TimelineRead[]): FailedRead | undefined {
  return reads.findLast((read) => read.result === ReadResult.Failed);
}
