import { Database } from "bun:sqlite";
import {
  closeSync,
  constants,
  copyFileSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { z } from "zod";
import { archiveDirOf, listArchive, nameAllows, readArchived } from "./archive-files.js";
import { searchDependents, writeFollows, writeSaves, writeSearchRows } from "./index-derive.js";
import { IndexIngest } from "./index-ingest.js";
import { INDEX_DDL, INDEX_SCHEMA_VERSION, indexFileOf, MetaKey } from "./index-schema.js";
import { ledgerDigest } from "./ledger-read.js";
import {
  factsOfResponse,
  INDEXED_NAME_OPERATIONS,
  type ResponseProblem,
} from "./response-facts.js";

/**
 * Builds `<store>/index.sqlite` from the response archive and the collections ledger. A build
 * never writes the index in place: it works on a staging file beside it and renames that over
 * the index once it is whole and flushed, so a reader sees the old index or the new one, and a
 * build that dies leaves the old one untouched.
 *
 * An update starts from a copy of the current index and reads only the responses it lacks. The
 * merge rules make that equal to a rebuild from nothing, which reads every response.
 */

export interface IndexBuildOptions {
  /** The clock for the build time recorded in the index; the system clock by default. */
  now?: () => Date;
  /** Whether the caller still holds the store's writer lock; asked before the index is replaced. */
  holdsStore?: () => boolean;
}

export interface IndexBuildResult {
  /** False when the archive and ledger hold nothing the index lacks; the file is left as it was. */
  changed: boolean;
  /** True when the index was built from nothing rather than added to. */
  rebuilt: boolean;
  /** Responses read from the archive in this build. */
  responsesRead: number;
  /** Of those, the ones that were unreadable or did not match their operation's schema. */
  problems: number;
  /** Those responses by name, each with why it yielded nothing. */
  problemResponses: { name: string; problem: ResponseProblem }[];
  /** Sightings of a user that carried an id and no field; they give no row. */
  bareUsers: number;
  tweets: number;
  users: number;
  saves: number;
  tombstones: number;
}

/** Sightings to gather before merging them into the stored rows. */
const FLUSH_AT = 20_000;

function metaValue(db: Database, key: MetaKey): string | undefined {
  const row: unknown = db.prepare("SELECT value FROM meta WHERE key = ?").get(key);
  return row === null ? undefined : z.object({ value: z.string() }).parse(row).value;
}

function setMeta(db: Database, key: MetaKey, value: string): void {
  db.prepare(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
  ).run(key, value);
}

function countOf(db: Database, table: string): number {
  const row: unknown = db.prepare(`SELECT count(*) AS n FROM ${table}`).get();
  return z.object({ n: z.number() }).parse(row).n;
}

/** A staging file is only ever renamed whole, so it skips the journal and syncs once at the end. */
function openStaging(file: string): Database {
  const db = new Database(file, { create: true });
  db.run("PRAGMA journal_mode = OFF");
  db.run("PRAGMA synchronous = OFF");
  return db;
}

function createStaging(file: string): Database {
  const db = openStaging(file);
  db.run(INDEX_DDL);
  setMeta(db, MetaKey.SchemaVersion, String(INDEX_SCHEMA_VERSION));
  return db;
}

/**
 * A copy of the current index to add to, or undefined when there is none this build can extend:
 * no index, one of another schema version, or a file that does not open as one.
 */
function copyCurrent(target: string, staging: string): Database | undefined {
  if (!existsSync(target)) {
    return undefined;
  }
  // A clone where the filesystem has them, so the copy costs no space until pages change.
  copyFileSync(target, staging, constants.COPYFILE_FICLONE);
  let db: Database | undefined;
  try {
    db = openStaging(staging);
    if (metaValue(db, MetaKey.SchemaVersion) === String(INDEX_SCHEMA_VERSION)) {
      return db;
    }
  } catch {
    // Not an index this version reads; fall through to a rebuild.
  }
  db?.close();
  rmSync(staging, { force: true });
  return undefined;
}

function flushToDisk(file: string): void {
  const descriptor = openSync(file, "r");
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

/** Puts the finished staging file in the index's place, unless another process has the store. */
function publish(staging: string, target: string, holdsStore: () => boolean): void {
  flushToDisk(staging);
  if (!holdsStore()) {
    throw new Error("another process took the store's lock");
  }
  renameSync(staging, target);
  // The rename itself is durable once its directory is.
  flushToDisk(path.dirname(target));
}

/** The staging database a build works on, and whether it starts from nothing. */
interface Staging {
  db: Database;
  ingest: IndexIngest;
  /** The responses already read into it. */
  indexed: Set<string>;
  rebuilt: boolean;
}

/**
 * Opens the staging file: for an update, a copy of the current index when it can be added to;
 * otherwise an empty index. An index that holds a response the archive no longer does cannot be
 * added to, since nothing takes a response's facts back out.
 */
function openForBuild(
  target: string,
  staging: string,
  update: boolean,
  archived: ReadonlySet<string>,
): Staging {
  const copy = update ? copyCurrent(target, staging) : undefined;
  if (copy) {
    const ingest = new IndexIngest(copy);
    const indexed = ingest.indexedNames();
    if ([...indexed].every((name) => archived.has(name))) {
      return { db: copy, ingest, indexed, rebuilt: false };
    }
    copy.close();
    rmSync(staging, { force: true });
  }
  const db = createStaging(staging);
  return { db, ingest: new IndexIngest(db), indexed: new Set(), rebuilt: true };
}

function countsOf(
  db: Database,
): Pick<IndexBuildResult, "tweets" | "users" | "saves" | "tombstones"> {
  return {
    tweets: countOf(db, "tweets"),
    users: countOf(db, "users"),
    saves: countOf(db, "collection_items"),
    tombstones: countOf(db, "tombstones"),
  };
}

/** Reads every response of `names` into the staging index. */
function ingestResponses(ingest: IndexIngest, archiveDir: string, names: readonly string[]): void {
  for (const name of names) {
    const record = readArchived(archiveDir, name);
    const facts = record ? factsOfResponse(record) : undefined;
    if (!record) {
      ingest.addUnreadable(name);
    } else if (facts) {
      ingest.add(name, record.archivedAt, record.status, facts);
    } else {
      ingest.addUnindexed(name, record.archivedAt, record.status);
    }
    if (ingest.pending >= FLUSH_AT) {
      ingest.flush();
    }
  }
  ingest.flush();
}

function build(storeDir: string, update: boolean, options: IndexBuildOptions): IndexBuildResult {
  const target = indexFileOf(storeDir);
  const staging = `${target}.building`;
  const archiveDir = archiveDirOf(storeDir);
  const holdsStore = options.holdsStore ?? (() => true);
  /** Removes this build's staging file. Without the lock, the file may be another build's. */
  const discard = (): void => {
    if (holdsStore()) {
      rmSync(staging, { force: true });
    }
  };
  mkdirSync(storeDir, { recursive: true });
  // A staging file here is a dead build's: one build runs at a time.
  rmSync(staging, { force: true });

  const names = listArchive(archiveDir).filter((name) => nameAllows(name, INDEXED_NAME_OPERATIONS));
  const digest = ledgerDigest(storeDir);
  const { db, ingest, indexed, rebuilt } = openForBuild(target, staging, update, new Set(names));
  let open = true;
  try {
    const unread = names.filter((name) => !indexed.has(name));
    if (!rebuilt && unread.length === 0 && metaValue(db, MetaKey.LedgerDigest) === digest) {
      const counts = countsOf(db);
      db.close();
      open = false;
      discard();
      return {
        changed: false,
        rebuilt: false,
        responsesRead: 0,
        problems: 0,
        problemResponses: [],
        bareUsers: 0,
        ...counts,
      };
    }

    ingestResponses(ingest, archiveDir, unread);
    db.transaction(() => {
      writeSearchRows(db, searchDependents(db, ingest.changedTweets, ingest.changedUsers));
      writeFollows(db, storeDir);
      writeSaves(db, storeDir);
      setMeta(db, MetaKey.LedgerDigest, digest);
      setMeta(db, MetaKey.BuiltAt, (options.now?.() ?? new Date()).toISOString());
    })();
    const result: IndexBuildResult = {
      changed: true,
      rebuilt,
      responsesRead: ingest.responsesRead,
      problems: ingest.problems.length,
      problemResponses: ingest.problems,
      bareUsers: ingest.bareUsers,
      ...countsOf(db),
    };
    db.close();
    open = false;
    publish(staging, target, holdsStore);
    return result;
  } catch (error) {
    if (open) {
      db.close();
    }
    discard();
    throw error;
  }
}

/** Builds the index from nothing, reading every indexed response in the archive. */
export function rebuildIndex(storeDir: string, options: IndexBuildOptions = {}): IndexBuildResult {
  return build(storeDir, false, options);
}

/**
 * Brings the index up to date, reading only the responses it has not read. The result equals a
 * rebuild's. It rebuilds when there is no index it can add to.
 */
export function updateIndex(storeDir: string, options: IndexBuildOptions = {}): IndexBuildResult {
  return build(storeDir, true, options);
}
