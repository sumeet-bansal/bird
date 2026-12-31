import {
  closeSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isNotFound } from "./files.js";

/**
 * The request record: every logged-in request any bird command sent in the last days, one line
 * each in `requests/<UTC day>.jsonl`, written before the request is sent. A line holds the time
 * and the operation and nothing else about the request.
 */

/** A day's file is kept while the day is at most this many days back; the window is one day. */
const DAYS_KEPT = 2;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_FILE = /^\d{4}-\d{2}-\d{2}\.jsonl$/;

/** Stands in for the operation of a request whose line can't be read. */
const UNREADABLE = "unreadable";

const RequestLineSchema = z.object({ at: z.iso.datetime(), operation: z.string() });

/** A request on record; `at` is undefined when its line can't be read. */
type RecordedRequest = { operation: string; at: Date | undefined };

function dayFile(date: Date): string {
  return `${date.toISOString().slice(0, 10)}.jsonl`;
}

/**
 * Appends one request. Many bird processes append at once, so the line goes out in a single
 * `O_APPEND` write, which the system places whole at the file's end. Throws when it can't be
 * written whole.
 */
export function recordRequest(dir: string, operation: string, at: Date): void {
  mkdirSync(dir, { recursive: true });
  const line = Buffer.from(`${JSON.stringify({ at: at.toISOString(), operation })}\n`);
  const fd = openSync(path.join(dir, dayFile(at)), "a");
  try {
    const written = writeSync(fd, line);
    if (written !== line.length) {
      throw new Error(`only ${written} of ${line.length} bytes were written`);
    }
  } finally {
    closeSync(fd);
  }
  removeOldDays(dir, at);
}

/** Removes the files past keeping. The request is on record by now, so a failure costs only disk. */
function removeOldDays(dir: string, now: Date): void {
  const oldest = dayFile(new Date(now.getTime() - DAYS_KEPT * DAY_MS));
  try {
    for (const file of readdirSync(dir)) {
      if (DAY_FILE.test(file) && file < oldest) {
        rmSync(path.join(dir, file), { force: true });
      }
    }
  } catch {
    // The next writer tries again.
  }
}

/**
 * The requests recorded on `date`'s UTC day. A line that can't be read still counts, under the
 * operation `unreadable`: once for each request it may hold, since a write cut short leaves its
 * line joined to the next one. Throws when the file is there but can't be read.
 */
export function readRequestDay(dir: string, date: Date): RecordedRequest[] {
  const text = ((): string => {
    try {
      return readFileSync(path.join(dir, dayFile(date)), "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        return "";
      }
      throw error;
    }
  })();
  return text
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line): RecordedRequest[] => {
      const request = parseLine(line);
      if (request) {
        return [{ operation: request.operation, at: new Date(request.at) }];
      }
      const requests = Math.max(1, line.split("{").length - 1);
      return Array.from({ length: requests }, () => ({ operation: UNREADABLE, at: undefined }));
    });
}

function parseLine(line: string): z.output<typeof RequestLineSchema> | undefined {
  try {
    return RequestLineSchema.safeParse(JSON.parse(line)).data;
  } catch {
    return undefined;
  }
}
