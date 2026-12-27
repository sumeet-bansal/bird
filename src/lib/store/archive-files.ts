import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";

/**
 * Reading the response archive as a store's record: `<store>/archive/YYYY/MM/DD/<time>-
 * <operation>-<id>.json.gz`, one gzip file per response, as `response-archive.ts` writes them.
 * A response is named by its path under `archive/` without the suffix.
 */

const SUFFIX = ".json.gz";

export function archiveDirOf(storeDir: string): string {
  return path.join(storeDir, "archive");
}

/** Every response in the archive, by name, in name order. A file being written starts with a dot. */
export function listArchive(archiveDir: string): string[] {
  if (!existsSync(archiveDir)) {
    return [];
  }
  return readdirSync(archiveDir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(SUFFIX) && !path.basename(file).startsWith("."))
    .map((file) => file.slice(0, -SUFFIX.length).split(path.sep).join("/"))
    .toSorted();
}

/**
 * Whether a response's name allows it to be one of `operations`. A name ends in its operation and
 * an 8-digit hex id; the operation is the last segment of the request's path with every other
 * character turned into a dash, so `followers/list.json` reads `list-json`. A name in another
 * form says nothing, so it is allowed.
 */
export function nameAllows(name: string, operations: readonly string[]): boolean {
  const named = /^(.*)-[0-9a-f]{8}$/.exec(path.posix.basename(name))?.[1];
  return named === undefined || operations.some((operation) => named.endsWith(`-${operation}`));
}

const ArchivedRecordSchema = z
  .object({
    archivedAt: z.iso.datetime(),
    url: z.url(),
    status: z.number(),
    body: z.string(),
  })
  .loose();

/** The fields of an archived response the index reads. */
export interface ArchivedRecord {
  /** When the response arrived, ISO 8601 with milliseconds, so two times compare as text. */
  archivedAt: string;
  url: URL;
  status: number;
  /** The body as text, exactly as received. */
  body: string;
}

/** Reads one response; undefined when the file is not gzip, not JSON, or not a response record. */
export function readArchived(archiveDir: string, name: string): ArchivedRecord | undefined {
  try {
    const text = gunzipSync(readFileSync(path.join(archiveDir, `${name}${SUFFIX}`))).toString(
      "utf8",
    );
    const parsed = ArchivedRecordSchema.safeParse(JSON.parse(text));
    if (!parsed.success) {
      return undefined;
    }
    return {
      archivedAt: new Date(parsed.data.archivedAt).toISOString(),
      url: new URL(parsed.data.url),
      status: parsed.data.status,
      body: parsed.data.body,
    };
  } catch (error) {
    // A missing file is a broken store, not a bad record: the caller listed it a moment ago.
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      throw error;
    }
    return undefined;
  }
}
