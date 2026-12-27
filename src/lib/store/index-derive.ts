import type { Database } from "bun:sqlite";
import { z } from "zod";
import { ContextState, DetailState, MetaKey } from "./index-schema.js";
import { readFollowReads, readLedgerEntries } from "./ledger-read.js";
import {
  type LedgerEntry,
  LedgerList,
  type LedgerWalk,
  SaveEventType,
  SaveStatus,
} from "./ledger-schema.js";
import { FollowList } from "./response-facts.js";

/**
 * The tables computed from other tables and the ledger rather than merged from responses: the
 * saves with their context states, the follow lists, and full-text search. Each is a function of
 * what the index and ledger hold, whatever order the responses were read in.
 */

/** The time and stated reason of the removal a removed save's status rests on: its last one. */
function removalOf(entry: LedgerEntry): { at: string | null; why: string | null } {
  switch (entry.status) {
    case SaveStatus.Present:
      return { at: null, why: null };
    case SaveStatus.Removed: {
      const removal = entry.events.findLast((event) => event.type === SaveEventType.Removed);
      return {
        at: removal?.at ?? null,
        why: (removal?.type === SaveEventType.Removed ? removal.why : undefined) ?? null,
      };
    }
  }
}

const LinksRowSchema = z.object({
  in_reply_to_id: z.string().nullable(),
  quoted_id: z.string().nullable(),
});
type Links = z.output<typeof LinksRowSchema>;

/** Follows one kind of link from tweet to tweet and says how far the index can. */
function chainState(
  start: string | null,
  next: (links: Links) => string | null,
  linksOf: (id: string) => Links | undefined,
  withheld: (id: string) => boolean,
): ContextState {
  if (start === null) {
    return ContextState.NotApplicable;
  }
  const seen = new Set<string>();
  let current: string | null = start;
  while (current !== null && !seen.has(current)) {
    seen.add(current);
    const links = linksOf(current);
    if (!links) {
      // A stored tweet outranks a tombstone, so the tombstone counts only for a tweet with no row.
      return withheld(current) ? ContextState.Unavailable : ContextState.Missing;
    }
    current = next(links);
  }
  return ContextState.Complete;
}

/** Rewrites `collection_items` and `context` from the ledger. */
export function writeSaves(db: Database, storeDir: string): void {
  db.run("DELETE FROM collection_items");
  db.run("DELETE FROM context");
  const insertItem = db.prepare(
    `INSERT INTO collection_items
       (collection, tweet_id, position, status, first_seen_at, removed_observed_at, removed_why, sort_index)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertContext = db.prepare(
    "INSERT INTO context (collection, tweet_id, ancestors, quotes, detail) VALUES (?, ?, ?, ?, ?)",
  );
  const selectLinks = db.prepare("SELECT in_reply_to_id, quoted_id FROM tweets WHERE id = ?");
  const selectTombstone = db.prepare("SELECT 1 FROM tombstones WHERE tweet_id = ?");
  const selectDetail = db.prepare("SELECT 1 FROM details WHERE tweet_id = ?");
  const cache = new Map<string, Links | undefined>();
  const linksOf = (id: string): Links | undefined => {
    if (!cache.has(id)) {
      const row: unknown = selectLinks.get(id);
      cache.set(id, row === null ? undefined : LinksRowSchema.parse(row));
    }
    return cache.get(id);
  };
  const withheld = (id: string): boolean => selectTombstone.get(id) !== null;

  for (const list of Object.values(LedgerList)) {
    const entries = readLedgerEntries(storeDir, list);
    for (const [position, entry] of entries.entries()) {
      const removal = removalOf(entry);
      insertItem.run(
        list,
        entry.tweetId,
        position,
        entry.status,
        entry.firstSeen,
        removal.at,
        removal.why,
        entry.sortIndex ?? null,
      );
      const own = linksOf(entry.tweetId);
      insertContext.run(
        list,
        entry.tweetId,
        own
          ? chainState(own.in_reply_to_id, (links) => links.in_reply_to_id, linksOf, withheld)
          : ContextState.Missing,
        own
          ? chainState(own.quoted_id, (links) => links.quoted_id, linksOf, withheld)
          : ContextState.Missing,
        selectDetail.get(entry.tweetId) === null ? DetailState.Pending : DetailState.Observed,
      );
    }
  }
}

const FollowPageRowSchema = z.object({ list: z.enum(FollowList), user_id: z.string() });
const PageRowSchema = z.object({
  archived_at: z.string().nullable(),
  problem: z.string().nullable(),
});

/**
 * Rewrites `follows` from the pages of the newest complete read of both follow lists that the
 * index could read whole. A read with a page it couldn't read is passed over for the one before,
 * since the users on that page would look unfollowed. Every page a read names must be in the
 * archive.
 */
export function writeFollows(db: Database, storeDir: string): void {
  db.run("DELETE FROM follows");
  db.prepare("DELETE FROM meta WHERE key = ?").run(MetaKey.FollowsAt);
  const selectPage = db.prepare("SELECT archived_at, problem FROM responses WHERE name = ?");
  const pagesOf = (read: LedgerWalk): Array<z.output<typeof PageRowSchema>> =>
    read.pages.map((page) => {
      const row: unknown = selectPage.get(page);
      if (row === null) {
        throw new Error(`follow read ${read.id} names a page the archive does not hold`);
      }
      return PageRowSchema.parse(row);
    });
  const read = readFollowReads(storeDir).findLast((candidate) =>
    pagesOf(candidate).every((page) => page.problem === null),
  );
  if (!read) {
    return;
  }
  const selectUsers = db.prepare(
    "SELECT list, user_id FROM follow_pages WHERE response = ? ORDER BY position",
  );
  const members = new Map<string, { following: boolean; follower: boolean }>();
  const times = pagesOf(read).flatMap((page) => page.archived_at ?? []);
  for (const page of read.pages) {
    for (const user of z.array(FollowPageRowSchema).parse(selectUsers.all(page))) {
      const current = members.get(user.user_id) ?? { following: false, follower: false };
      switch (user.list) {
        case FollowList.Following:
          members.set(user.user_id, { ...current, following: true });
          break;
        case FollowList.Followers:
          members.set(user.user_id, { ...current, follower: true });
          break;
      }
    }
  }
  const insert = db.prepare("INSERT INTO follows (user_id, following, follower) VALUES (?, ?, ?)");
  for (const [userId, member] of members) {
    insert.run(userId, member.following ? 1 : 0, member.follower ? 1 : 0);
  }
  const followsAt = times.toSorted()[0];
  if (followsAt !== undefined) {
    db.prepare("INSERT INTO meta (key, value) VALUES (?, ?)").run(MetaKey.FollowsAt, followsAt);
  }
}

const SearchRowSchema = z.object({
  text: z.string(),
  title: z.string().nullable(),
  body: z.string().nullable(),
  screen_name: z.string().nullable(),
  name: z.string().nullable(),
  quoted_text: z.string().nullable(),
  quoted_title: z.string().nullable(),
});

/** A tweet's text for search, under its article's title when it carries one. */
function titled(title: string | null, text: string): string {
  return title === null ? text : `${title}\n${text}`;
}

/**
 * Rewrites the search rows of `tweetIds`: a tweet's text with its article, its author's names,
 * and the text of the tweet it quotes. An article's text finds the tweet that carries it, never a
 * tweet quoting that one.
 */
export function writeSearchRows(db: Database, tweetIds: Iterable<string>): void {
  const select = db.prepare(
    `SELECT t.text AS text, json_extract(t.article, '$.title') AS title,
            json_extract(t.article, '$.body') AS body, u.screen_name AS screen_name, u.name AS name,
            q.text AS quoted_text, json_extract(q.article, '$.title') AS quoted_title
     FROM tweets t LEFT JOIN users u ON u.id = t.author_id LEFT JOIN tweets q ON q.id = t.quoted_id
     WHERE t.id = ?`,
  );
  const remove = db.prepare("DELETE FROM tweets_fts WHERE rowid = ?");
  const insert = db.prepare(
    "INSERT INTO tweets_fts (rowid, tweet_id, text, author, quoted) VALUES (?, ?, ?, ?, ?)",
  );
  for (const id of tweetIds) {
    // A tweet id is a 64-bit integer, so it is the search row's rowid as well.
    const rowid = BigInt(id);
    remove.run(rowid);
    const found: unknown = select.get(id);
    if (found === null) {
      continue;
    }
    const row = SearchRowSchema.parse(found);
    const text = titled(row.title, row.text);
    insert.run(
      rowid,
      id,
      row.body === null ? text : `${text}\n${row.body}`,
      row.screen_name === null ? "" : `${row.screen_name} ${row.name ?? ""}`.trim(),
      row.quoted_text === null ? "" : titled(row.quoted_title, row.quoted_text),
    );
  }
}

const IdRowSchema = z.object({ id: z.string() });

/**
 * The tweets whose search row a change can reach: each changed tweet, each tweet quoting one, and
 * each tweet by a changed user.
 */
export function searchDependents(
  db: Database,
  tweetIds: ReadonlySet<string>,
  userIds: ReadonlySet<string>,
): Set<string> {
  const quoting = db.prepare("SELECT id FROM tweets WHERE quoted_id = ?");
  const authored = db.prepare("SELECT id FROM tweets WHERE author_id = ?");
  const ids = (rows: unknown[]): string[] => rows.map((row) => IdRowSchema.parse(row).id);
  return new Set([
    ...tweetIds,
    ...[...tweetIds].flatMap((id) => ids(quoting.all(id))),
    ...[...userIds].flatMap((id) => ids(authored.all(id))),
  ]);
}
