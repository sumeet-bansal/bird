import { randomUUID } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import { z } from "zod";
import { isNotFound, writeFileDurable } from "./store/files.js";

/** X's query for a temporary key to the account's chats on grok.com. */
export const GROK_KEY_OPERATION = "grokAccountJwtQuery";

/**
 * DMs are other people's private messages; account pages hold the owner's settings; the answer to
 * the key query is a credential.
 */
const NOT_ARCHIVED = new RegExp(String.raw`/dm/|/account/|/settings\b|/${GROK_KEY_OPERATION}\b`);
const RATE_LIMIT_HEADERS = [
  "x-rate-limit-limit",
  "x-rate-limit-remaining",
  "x-rate-limit-reset",
  "retry-after",
];
const ARCHIVE_SUFFIX = ".json.gz";

const ArchivedResponseSchema = z.object({
  archivedAt: z.string(),
  method: z.string(),
  url: z.string(),
  status: z.number(),
  rateLimit: z.record(z.string(), z.string()),
  body: z.string(),
});
export type ArchivedResponse = z.output<typeof ArchivedResponseSchema>;

/** Whether a response to `url` is kept: everything except DMs, account settings and Grok keys. */
export function isArchived(url: string): boolean {
  return !NOT_ARCHIVED.test(url);
}

/**
 * What a request asks for: the last path segment, which is the GraphQL operation name or the REST
 * resource. A direct-message URL ends in the conversation's id, so its name is cut before that.
 */
export function operationOf(url: string): string {
  const { pathname } = new URL(url);
  const name = /\/(dm\/[^/]+)/.exec(pathname)?.[1] ?? pathname.split("/").at(-1) ?? "response";
  return name.replace(/[^a-zA-Z0-9]+/g, "-") || "response";
}

/** A fresh id for one archive record, the last part of its file name. */
export function newArchiveId(): string {
  return randomUUID().slice(0, 8);
}

/** The rate-limit headers an archive record keeps; request headers are never stored. */
function rateLimitOf(headers: Headers): Record<string, string> {
  return Object.fromEntries(
    RATE_LIMIT_HEADERS.flatMap((name) => {
      const value = headers.get(name);
      return value ? [[name, value]] : [];
    }),
  );
}

/**
 * Saves one response as its own gzip file, so concurrent bird processes never share a write and
 * a crash leaves no partial entry. Returns the record's name: its path under the archive without
 * `.json.gz`, which is how the ledger refers to it. Throws when the record can't be written.
 */
export function writeArchiveEntry(
  dir: string,
  entry: ArchivedResponse,
  id: string = newArchiveId(),
): string {
  const day = entry.archivedAt.slice(0, 10).replaceAll("-", "/");
  const stamp = entry.archivedAt.replaceAll(/[:.]/g, "-");
  const name = `${day}/${stamp}-${operationOf(entry.url)}-${id}`;
  writeFileDurable(path.join(dir, `${name}${ARCHIVE_SUFFIX}`), gzipSync(JSON.stringify(entry)));
  return name;
}

/** Reads the record `name` refers to. Throws when it is missing or isn't an archive record. */
export function readArchiveEntry(dir: string, name: string): ArchivedResponse {
  const text = gunzipSync(readFileSync(path.join(dir, `${name}${ARCHIVE_SUFFIX}`))).toString(
    "utf8",
  );
  return ArchivedResponseSchema.parse(JSON.parse(text));
}

function dayPath(date: Date): string {
  return date.toISOString().slice(0, 10).replaceAll("-", "/");
}

/**
 * The name of the record written with `id` for a request sent at `sentAt`, if its response was
 * archived: the id is chosen before the request is sent, so a run killed between receiving a
 * response and recording it finds the response again. A response is archived on the day it
 * arrives, which is the day it was sent or the next.
 */
export function findArchiveEntry(
  dir: string,
  operation: string,
  id: string,
  sentAt: Date,
): string | undefined {
  const ending = `-${operation}-${id}${ARCHIVE_SUFFIX}`;
  const days = [dayPath(sentAt), dayPath(new Date(sentAt.getTime() + 24 * 60 * 60 * 1000))];
  for (const day of days) {
    const dayDir = path.join(dir, day);
    if (!existsSync(dayDir)) {
      continue;
    }
    const file = readdirSync(dayDir).find((entry) => entry.endsWith(ending));
    if (file) {
      return `${day}/${file.slice(0, -ARCHIVE_SUFFIX.length)}`;
    }
  }
  return undefined;
}

/** The records of one archive day, from their file names, for counting requests. */
export function listArchiveDay(
  dir: string,
  date: Date,
): Array<{ id: string; operation: string; at: Date }> {
  const files = ((): string[] => {
    try {
      return readdirSync(path.join(dir, dayPath(date)));
    } catch (error) {
      if (isNotFound(error)) {
        return [];
      }
      throw error;
    }
  })();
  return files.flatMap((file) => {
    // <YYYY-MM-DD>T<HH-MM-SS-mmm>Z-<operation>-<id>.json.gz
    const match =
      /^(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z-(.+)-([0-9a-f]{8})\.json\.gz$/.exec(
        file,
      );
    if (!match) {
      return [];
    }
    const [, ymd, hh, mm, ss, ms, operation, id] = match;
    const at = new Date(`${ymd}T${hh}:${mm}:${ss}.${ms}Z`);
    return operation && id && !Number.isNaN(at.getTime()) ? [{ id, operation, at }] : [];
  });
}

/** The archive record of one response, as received. */
export function archiveEntryOf(
  url: string,
  init: RequestInit,
  response: { status: number; headers: Headers },
  body: string,
  at: Date,
): ArchivedResponse {
  return {
    archivedAt: at.toISOString(),
    method: init.method ?? "GET",
    url,
    status: response.status,
    rateLimit: rateLimitOf(response.headers),
    body,
  };
}
