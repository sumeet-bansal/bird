import path from "node:path";

/**
 * Where the store lives: the response archive, the collections ledger, the index, sync's working
 * state and the halt. One process has one store, set once at startup from the config file.
 */
export type StorePaths = {
  root: string;
  /** Every response bird receives and isn't told to keep elsewhere, one gzip file each. */
  archive: string;
  /** Likes and bookmarks as entries with their history, and the walk records. */
  collections: string;
  /** The reads of the home pages, one file per page. */
  timelines: string;
  /** The account's chats with Grok, one file each. */
  grokChats: string;
  /** Which account the store belongs to, written by the first run of any sync job. */
  account: string;
  /** Which Grok account the chats belong to, written by the first run of `bird sync grok`. */
  grokAccount: string;
  /** Derived from the archive and the ledger; deleting it loses nothing. */
  index: string;
  /** Sync's working state: its requests of the last 24 hours, attempt counts, the last outcome. */
  state: string;
  /** The working state of `bird sync timelines`: its own requests of the last 24 hours. */
  timelinesState: string;
  /** The working state of `bird sync grok`: its requests to X, to grok.com and for embeds. */
  grokState: string;
  /** Every logged-in request of the last days, by any bird command, one file per UTC day. */
  requests: string;
  /** Present while every logged-in request is refused. Any bird process may write it. */
  halt: string;
  /** Held by the one process that is checking whether a lock is over. */
  haltCheckLock: string;
  /** Held by the one `bird sync` run that may write the ledger, the index and sync's state. */
  lock: string;
  /** Held by the one `bird sync timelines` run that may write the timelines and its state. */
  timelinesLock: string;
  /** Held by the one `bird sync grok` run that may write the chats and its state. */
  grokLock: string;
};

export function storePaths(root: string): StorePaths {
  return {
    root,
    archive: path.join(root, "archive"),
    collections: path.join(root, "collections"),
    timelines: path.join(root, "timelines"),
    grokChats: path.join(root, "grok"),
    account: path.join(root, "account.json"),
    grokAccount: path.join(root, "grok-account.json"),
    index: path.join(root, "index.sqlite"),
    state: path.join(root, "sync-state.json"),
    timelinesState: path.join(root, "timelines-state.json"),
    grokState: path.join(root, "grok-state.json"),
    requests: path.join(root, "requests"),
    halt: path.join(root, "halt.json"),
    haltCheckLock: path.join(root, "halt-check.lock"),
    lock: path.join(root, "sync.lock"),
    timelinesLock: path.join(root, "timelines.lock"),
    grokLock: path.join(root, "grok.lock"),
  };
}

/**
 * The store root the config file names: its `storeDir`, a relative path or a leading `~/` taken
 * from the home directory, else `~/.local/share/bird`. Every invocation must reach the same store,
 * so the working directory plays no part.
 */
export function resolveStoreDir(input: { configured: string | undefined; home: string }): string {
  const configured = input.configured?.trim();
  if (!configured) {
    return path.join(input.home, ".local", "share", "bird");
  }
  return path.resolve(input.home, configured.startsWith("~/") ? configured.slice(2) : configured);
}

let current: string | null = null;
let movedArchive: string | undefined;

/**
 * Sets this process's store, and the folder its responses go to when that isn't the store's own.
 * The CLI does it once at startup from the config file and `BIRD_ARCHIVE_DIR`; a test process has
 * no store until a test sets one, so a test run never reads or writes a real store.
 */
export function useStoreDir(dir: string | null, archive?: string): void {
  current = dir;
  movedArchive = archive;
}

/**
 * Where a command other than sync archives its responses: the archive of the store at `root`,
 * unless this process sends them elsewhere. Nothing else of the store ever moves.
 */
export function archiveDirFor(root: string): string {
  return movedArchive ?? storePaths(root).archive;
}

/** The store root, or null when this process has no store. */
export function storeDir(): string | null {
  return current;
}
