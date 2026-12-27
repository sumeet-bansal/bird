import { constants, copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type IndexBuildResult, rebuildIndex, updateIndex } from "../store/index-build.js";
import { IndexFacts, requireIndex, type TweetFacts } from "../store/index-facts.js";
import { indexFileOf } from "../store/index-schema.js";
import type { ThreadPage } from "../store/thread-pages.js";

/**
 * What sync asks of the store's index: bring it up to date, rebuild it, and say what it holds
 * about one tweet. The index is derived from the archive and the ledger; sync never writes it
 * directly, and plans context fetches only from what it answers.
 */
export interface StoreIndex {
  /** Indexes every response and ledger change since the last update. */
  update(): Pick<IndexBuildResult, "problemResponses">;
  /** Rebuilds the index from the archive and the ledger alone. */
  rebuild(): IndexBuildResult;
  /** What the index holds about a tweet; undefined when it has never seen the id. */
  facts(tweetId: string): TweetFacts | undefined;
  close(): void;
}

/**
 * The index of the store at `storeDir`, for the process that holds the writer lock: nothing else
 * replaces the file, so it is read in place and opened again after each build of its own.
 */
export class LockedIndex implements StoreIndex {
  private open: IndexFacts | undefined;
  private readonly pages = new Map<string, ThreadPage | undefined>();

  constructor(
    private readonly storeDir: string,
    private readonly now: () => Date,
    private readonly holdsStore: () => boolean,
  ) {}

  update(): IndexBuildResult {
    this.close();
    return updateIndex(this.storeDir, { now: this.now, holdsStore: this.holdsStore });
  }

  rebuild(): IndexBuildResult {
    this.close();
    return rebuildIndex(this.storeDir, { now: this.now, holdsStore: this.holdsStore });
  }

  facts(tweetId: string): TweetFacts | undefined {
    this.open ??= new IndexFacts(this.storeDir, this.pages);
    return this.open.facts(tweetId);
  }

  close(): void {
    this.open?.close();
    this.open = undefined;
  }
}

/**
 * Runs `work` over a private copy of the index, for a reader without the writer lock: a run may
 * rename a new index over the file at any time, which can fail a connection that has it open. The
 * copy is a clone where the filesystem has them, and is made only when `work` asks for a fact.
 */
export function withIndexCopy<T>(
  storeDir: string,
  work: (facts: (tweetId: string) => TweetFacts | undefined) => T,
): T {
  let copy: { dir: string; index: IndexFacts } | undefined;
  const openCopy = (): { dir: string; index: IndexFacts } => {
    requireIndex(storeDir);
    const dir = mkdtempSync(path.join(tmpdir(), "bird-index-"));
    try {
      const file = path.join(dir, "index.sqlite");
      copyFileSync(indexFileOf(storeDir), file, constants.COPYFILE_FICLONE);
      return { dir, index: new IndexFacts(storeDir, new Map(), file) };
    } catch (error) {
      rmSync(dir, { recursive: true, force: true });
      throw error;
    }
  };
  try {
    return work((tweetId) => {
      copy ??= openCopy();
      return copy.index.facts(tweetId);
    });
  } finally {
    copy?.index.close();
    if (copy) {
      rmSync(copy.dir, { recursive: true, force: true });
    }
  }
}
