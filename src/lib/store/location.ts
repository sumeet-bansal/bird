import path from "node:path";

/**
 * Where the store lives: the response archive, the collections ledger, the index, sync's working
 * state and the halt. One process has one store, set once at startup from the config file.
 */
export type StorePaths = {
  root: string;
  /** Every response bird receives, one gzip file each. */
  archive: string;
  /** Likes and bookmarks as entries with their history, and the walk records. */
  collections: string;
  /** Which account the store belongs to, written by the first sync run. */
  account: string;
  /** Derived from the archive and the ledger; deleting it loses nothing. */
  index: string;
  /** Sync's working state: its requests of the last 24 hours, attempt counts, the last outcome. */
  state: string;
  /** Every logged-in request of the last days, by any bird command, one file per UTC day. */
  requests: string;
  /** Present while every logged-in request is refused. Any bird process may write it. */
  halt: string;
  /** Held by the one sync run that may write. */
  lock: string;
};

export function storePaths(root: string): StorePaths {
  return {
    root,
    archive: path.join(root, "archive"),
    collections: path.join(root, "collections"),
    account: path.join(root, "account.json"),
    index: path.join(root, "index.sqlite"),
    state: path.join(root, "sync-state.json"),
    requests: path.join(root, "requests"),
    halt: path.join(root, "halt.json"),
    lock: path.join(root, "sync.lock"),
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

/**
 * Sets this process's store. The CLI does it once at startup from the config file; a test
 * process has no store until a test sets one, so a test run never reads or writes a real store.
 */
export function useStoreDir(dir: string | null): void {
  current = dir;
}

/** The store root, or null when this process has no store. */
export function storeDir(): string | null {
  return current;
}
