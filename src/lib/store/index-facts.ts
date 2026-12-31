import { Database, type Statement } from "bun:sqlite";
import { existsSync } from "node:fs";
import { z } from "zod";
import { archiveDirOf, readArchived } from "./archive-files.js";
import { INDEX_SCHEMA_VERSION, indexFileOf, MetaKey } from "./index-schema.js";
import { Route } from "./records.js";
import { ResponseKind } from "./response-facts.js";
import {
  readThreadPage,
  threadCursor,
  type ThreadPage,
  type ThreadStart,
  type ThreadTweets,
} from "./thread-pages.js";

/** What the index holds about one tweet, as `bird sync` reads it to plan what to fetch. */

/** Where a tweet's stored content came from. */
export enum TweetContent {
  /** No response shows the tweet's content. */
  None = "none",
  /** Only an embed answer shows it: no thread, no replies, and a long post cut at 280 characters. */
  Embed = "embed",
  /** A logged-in response shows it. */
  LoggedIn = "logged-in",
}

export type TweetFacts = {
  content: TweetContent;
  /** The stored text is cut short: a long post only an embed answer shows. */
  truncated: boolean;
  /** Twitter withholds the tweet, or says it doesn't exist, and hasn't shown it since. */
  unavailable: boolean;
  /** When it was posted, in Unix milliseconds; null while no response shows its content. */
  publishedAt: number | null;
  /**
   * When the newest 200 conversation response that lists the tweet as an entry of its own
   * arrived; null when none does.
   */
  conversationAt: string | null;
  /** An embed answer settled the tweet: it, a tombstone, or a "not found". */
  embedAnswered: boolean;
  inReplyTo: string | null;
  quotes: string | null;
  /** Where the author's thread continues when the stored conversation was cut short. */
  threadCursor: string | null;
};

const FactsRowSchema = z.object({
  route: z.enum(Route).nullable(),
  text_truncated: z.number().nullable(),
  author_id: z.string().nullable(),
  published_at: z.number().nullable(),
  in_reply_to_id: z.string().nullable(),
  quoted_id: z.string().nullable(),
  last_seen_at: z.string().nullable(),
  withheld_at: z.string().nullable(),
  conversation_at: z.string().nullable(),
  embed_answered: z.number(),
});

const NameRowSchema = z.object({ name: z.string() });
const LinksRowSchema = z.object({
  author_id: z.string().nullable(),
  in_reply_to_id: z.string().nullable(),
});

function contentOf(route: Route | null): TweetContent {
  switch (route) {
    case Route.LoggedIn:
      return TweetContent.LoggedIn;
    case Route.Embed:
      return TweetContent.Embed;
    case null:
      return TweetContent.None;
  }
}

/** Throws when the store has no index to open. */
export function requireIndex(storeDir: string): void {
  if (!existsSync(indexFileOf(storeDir))) {
    throw new Error("the store has no index: run `bird sync --rebuild`");
  }
}

/** An index opened to answer questions about single tweets. */
export class IndexFacts {
  private readonly db: Database;
  private readonly select: Statement;
  private readonly selectLinks: Statement;
  private readonly selectReply: Statement;
  private readonly selectDetails: Statement;

  /**
   * Opens the index of the store at `storeDir`, from `file` when a caller reads a copy. `pages`
   * keeps the conversation pages already read; an archived response never changes, so one map
   * serves every index of a store.
   */
  constructor(
    private readonly storeDir: string,
    private readonly pages: Map<string, ThreadPage | undefined>,
    file: string = indexFileOf(storeDir),
  ) {
    requireIndex(storeDir);
    this.db = new Database(file, { readonly: true });
    const version: unknown = this.db
      .prepare("SELECT value FROM meta WHERE key = ?")
      .get(MetaKey.SchemaVersion);
    if (
      z.object({ value: z.string() }).safeParse(version).data?.value !==
      String(INDEX_SCHEMA_VERSION)
    ) {
      this.db.close();
      throw new Error("the index has another schema version: run `bird sync --rebuild`");
    }
    this.select = this.db.prepare(
      `SELECT t.route, t.text_truncated, t.author_id, t.published_at, t.in_reply_to_id,
              t.quoted_id, t.last_seen_at, w.observed_at AS withheld_at,
              (SELECT observed_at FROM details WHERE tweet_id = asked.id) AS conversation_at,
              EXISTS (SELECT 1 FROM embed_answers WHERE tweet_id = asked.id) AS embed_answered
       FROM (SELECT ? AS id) asked
       LEFT JOIN tweets t ON t.id = asked.id LEFT JOIN tombstones w ON w.tweet_id = asked.id`,
    );
    this.selectLinks = this.db.prepare("SELECT author_id, in_reply_to_id FROM tweets WHERE id = ?");
    this.selectReply = this.db.prepare(
      "SELECT 1 FROM tweets WHERE in_reply_to_id = ? AND author_id = ? AND last_seen_at >= ? LIMIT 1",
    );
    this.selectDetails = this.db.prepare(
      `SELECT name FROM responses WHERE subject = ? AND kind = '${ResponseKind.TweetDetail}'
         AND status = 200 AND problem IS NULL ORDER BY archived_at DESC, name DESC`,
    );
  }

  close(): void {
    this.db.close();
  }

  /** What the index holds about `tweetId`; undefined when no response said anything of it. */
  facts(tweetId: string): TweetFacts | undefined {
    const row = FactsRowSchema.parse(this.select.get(tweetId));
    const embedAnswered = row.embed_answered === 1;
    if (
      row.route === null &&
      row.withheld_at === null &&
      row.conversation_at === null &&
      !embedAnswered
    ) {
      return undefined;
    }
    return {
      content: contentOf(row.route),
      truncated: row.text_truncated === 1,
      unavailable:
        row.withheld_at !== null &&
        (row.last_seen_at === null || row.last_seen_at <= row.withheld_at),
      publishedAt: row.published_at,
      conversationAt: row.conversation_at,
      embedAnswered,
      inReplyTo: row.in_reply_to_id,
      quotes: row.quoted_id,
      threadCursor:
        row.conversation_at !== null && row.author_id !== null && row.published_at !== null
          ? this.threadCursorOf({
              id: tweetId,
              authorId: row.author_id,
              publishedAt: row.published_at,
            })
          : null,
    };
  }

  private linksOf(tweetId: string): z.output<typeof LinksRowSchema> | undefined {
    const row: unknown = this.selectLinks.get(tweetId);
    return row === null ? undefined : LinksRowSchema.parse(row);
  }

  private readonly tweets: ThreadTweets = {
    authorOf: (id) => this.linksOf(id)?.author_id ?? undefined,
    parentOf: (id) => this.linksOf(id)?.in_reply_to_id ?? undefined,
    hasReplyBy: (id, authorId, since) => this.selectReply.get(id, authorId, since) !== null,
  };

  /** Read from the archived conversation, and only for a tweet its author replied to. */
  private threadCursorOf(start: ThreadStart): string | null {
    if (!this.tweets.hasReplyBy(start.id, start.authorId, "")) {
      return null;
    }
    const names = z.array(NameRowSchema).parse(this.selectDetails.all(start.id));
    const pages = names.flatMap(({ name }) => this.pageOf(name) ?? []);
    return threadCursor(start, pages, this.tweets);
  }

  private pageOf(name: string): ThreadPage | undefined {
    if (!this.pages.has(name)) {
      const record = readArchived(archiveDirOf(this.storeDir), name);
      this.pages.set(name, record && readThreadPage(record));
    }
    return this.pages.get(name);
  }
}
