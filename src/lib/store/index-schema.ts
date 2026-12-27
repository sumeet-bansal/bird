import path from "node:path";

/**
 * The index's schema: `<store>/index.sqlite`, derived in full from the response archive and the
 * collections ledger. `README.md` → Index documents the tables for readers; bump
 * `INDEX_SCHEMA_VERSION` with any change a reader could notice.
 */

export const INDEX_SCHEMA_VERSION = 2;

export function indexFileOf(storeDir: string): string {
  return path.join(storeDir, "index.sqlite");
}

/** How complete one chain of a save's context is in the index. */
export enum ContextState {
  /** The save has no such chain: it is not a reply, or quotes nothing. */
  NotApplicable = "not-applicable",
  /** Every tweet to the end of the chain has a row. */
  Complete = "complete",
  /** A tweet the chain needs has no row and no tombstone. */
  Missing = "missing",
  /** Twitter withheld a tweet the chain needs. */
  Unavailable = "unavailable",
}

/** Whether a save's own conversation is in the archive. */
export enum DetailState {
  Observed = "observed",
  Pending = "pending",
}

/** The keys of the `meta` table. */
export enum MetaKey {
  SchemaVersion = "schema_version",
  /** When the build that wrote this file ran. */
  BuiltAt = "built_at",
  /** The fetch time of the first page of the follow-list read `follows` holds; absent with none. */
  FollowsAt = "follows_at",
  /** A digest of the ledger files the build read. */
  LedgerDigest = "ledger_digest",
}

export const INDEX_DDL = `
CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL) WITHOUT ROWID;

CREATE TABLE responses (
  name TEXT PRIMARY KEY,
  -- Null for a file that could not be read as a response record.
  archived_at TEXT,
  kind TEXT,
  status INTEGER,
  subject TEXT,
  problem TEXT
) WITHOUT ROWID;
CREATE INDEX responses_subject ON responses(subject);

CREATE TABLE tweets (
  id TEXT PRIMARY KEY,
  author_id TEXT,
  published_at INTEGER NOT NULL,
  created_at TEXT,
  text TEXT NOT NULL,
  lang TEXT,
  conversation_id TEXT,
  in_reply_to_id TEXT,
  in_reply_to_user_id TEXT,
  quoted_id TEXT,
  retweeted_id TEXT,
  is_note INTEGER NOT NULL,
  text_truncated INTEGER NOT NULL,
  media TEXT NOT NULL,
  links TEXT NOT NULL,
  card TEXT,
  article TEXT,
  metrics TEXT,
  route TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  response TEXT NOT NULL,
  field_responses TEXT
);
CREATE INDEX tweets_reply ON tweets(in_reply_to_id);
CREATE INDEX tweets_quoted ON tweets(quoted_id);
CREATE INDEX tweets_conversation_author ON tweets(conversation_id, author_id);
CREATE INDEX tweets_author ON tweets(author_id, published_at);

CREATE TABLE users (
  id TEXT PRIMARY KEY,
  screen_name TEXT,
  name TEXT,
  description TEXT,
  avatar_url TEXT,
  verified INTEGER,
  following INTEGER,
  followed_by INTEGER,
  followers INTEGER,
  route TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  response TEXT NOT NULL,
  field_responses TEXT
);
CREATE INDEX users_screen_name ON users(screen_name);

CREATE TABLE sightings (
  tweet_id TEXT NOT NULL,
  response TEXT NOT NULL,
  PRIMARY KEY (tweet_id, response)
) WITHOUT ROWID;

CREATE TABLE video_renditions (
  tweet_id TEXT NOT NULL,
  image_url TEXT NOT NULL,
  url TEXT NOT NULL,
  content_type TEXT,
  bitrate INTEGER,
  width INTEGER,
  height INTEGER,
  response TEXT NOT NULL,
  PRIMARY KEY (tweet_id, image_url, url)
) WITHOUT ROWID;

CREATE TABLE tombstones (
  tweet_id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  reason TEXT,
  observed_at TEXT NOT NULL,
  route TEXT NOT NULL,
  response TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE details (
  tweet_id TEXT PRIMARY KEY,
  observed_at TEXT NOT NULL,
  response TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE embed_answers (
  tweet_id TEXT PRIMARY KEY,
  outcome TEXT NOT NULL,
  observed_at TEXT NOT NULL,
  response TEXT NOT NULL
) WITHOUT ROWID;

CREATE TABLE follow_pages (
  response TEXT NOT NULL,
  position INTEGER NOT NULL,
  list TEXT NOT NULL,
  user_id TEXT NOT NULL,
  PRIMARY KEY (response, position)
) WITHOUT ROWID;

CREATE TABLE follows (
  user_id TEXT PRIMARY KEY,
  following INTEGER NOT NULL,
  follower INTEGER NOT NULL
) WITHOUT ROWID;

CREATE TABLE collection_items (
  collection TEXT NOT NULL,
  tweet_id TEXT NOT NULL,
  position INTEGER NOT NULL,
  status TEXT NOT NULL,
  first_seen_at TEXT NOT NULL,
  removed_observed_at TEXT,
  removed_why TEXT,
  sort_index TEXT,
  PRIMARY KEY (collection, tweet_id)
) WITHOUT ROWID;
CREATE UNIQUE INDEX collection_items_position ON collection_items(collection, position);

CREATE TABLE context (
  collection TEXT NOT NULL,
  tweet_id TEXT NOT NULL,
  ancestors TEXT NOT NULL,
  quotes TEXT NOT NULL,
  detail TEXT NOT NULL,
  PRIMARY KEY (collection, tweet_id)
) WITHOUT ROWID;

CREATE VIRTUAL TABLE tweets_fts USING fts5(
  tweet_id UNINDEXED, text, author, quoted, tokenize = 'unicode61 remove_diacritics 2'
);
`;
