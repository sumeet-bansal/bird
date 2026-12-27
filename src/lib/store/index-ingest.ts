import type { Database, Statement } from "bun:sqlite";
import { z } from "zod";
import type { EmbedOutcome } from "./embed-answer.js";
import {
  type StoredRow,
  TweetRowSchema,
  tweetRowOf,
  tweetStateOf,
  UserRowSchema,
  userRowOf,
  userStateOf,
} from "./index-rows.js";
import {
  betterTombstone,
  type EntityState,
  type FieldStrengths,
  mergeStates,
  newerResponse,
  type ResponseStamp,
  sightingState,
  type StampOf,
  type TombstoneState,
  TWEET_STRENGTHS,
} from "./merge.js";
import {
  Route,
  TombstoneKind,
  type TweetFields,
  type UserFields,
  type VideoRendition,
} from "./records.js";
import {
  type FollowList,
  type ResponseFacts,
  type ResponseKind,
  ResponseProblem,
} from "./response-facts.js";

/**
 * Adds responses to the index. Responses gather in a batch, where what they show of each tweet
 * and user is merged in memory; a flush then merges the batch with the rows already stored, in
 * one transaction. Every merge is one of `merge.ts`'s, so the rows depend only on which responses
 * were added, never on their order or on how they fell into batches.
 */

interface ResponseRow {
  name: string;
  archivedAt: string | null;
  kind: ResponseKind | null;
  status: number | null;
  subject: string | null;
  problem: ResponseProblem | null;
}

interface Batch {
  responses: ResponseRow[];
  tweets: Map<string, EntityState<TweetFields>>;
  users: Map<string, EntityState<UserFields>>;
  sightings: { tweetId: string; response: string }[];
  /** Keyed by tweet, media and rendition URL: each rendition as its newest response lists it. */
  renditions: Map<string, { tweetId: string; rendition: VideoRendition; response: string }>;
  tombstones: Map<string, TombstoneState>;
  /** Per tweet, the newest response holding its own conversation. */
  details: Map<string, string>;
  /** Per asked tweet, the newest embed answer that settled it. */
  embedAnswers: Map<string, { outcome: EmbedOutcome; response: string }>;
  followPages: { response: string; list: FollowList; userIds: string[] }[];
}

function emptyBatch(): Batch {
  return {
    responses: [],
    tweets: new Map(),
    users: new Map(),
    sightings: [],
    renditions: new Map(),
    tombstones: new Map(),
    details: new Map(),
    embedAnswers: new Map(),
    followPages: [],
  };
}

const StampRowSchema = z.object({
  name: z.string(),
  archived_at: z.string().nullable(),
  subject: z.string().nullable(),
});
const TombstoneRowSchema = z.object({
  kind: z.enum(TombstoneKind),
  reason: z.string().nullable(),
  route: z.enum(Route),
  response: z.string(),
});
const ResponseColumnSchema = z.object({ response: z.string() });

/** `INSERT … ON CONFLICT DO UPDATE` over every column of a row keyed by `id`. */
function upsertById(db: Database, table: string, row: StoredRow): Statement {
  const columns = Object.keys(row);
  const updates = columns.filter((column) => column !== "id").map((c) => `${c} = excluded.${c}`);
  return db.prepare(
    `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map((c) => `$${c}`).join(", ")})
     ON CONFLICT(id) DO UPDATE SET ${updates.join(", ")}`,
  );
}

function bindings(row: StoredRow): Record<string, string | number | null> {
  return Object.fromEntries(Object.entries(row).map(([column, value]) => [`$${column}`, value]));
}

function sameRow(stored: Record<string, unknown>, next: StoredRow): boolean {
  return Object.entries(next).every(([column, value]) => stored[column] === value);
}

export class IndexIngest {
  private batch = emptyBatch();
  private readonly stamps = new Map<string, ResponseStamp>();
  /** The tweets and users whose rows this run changed. */
  readonly changedTweets = new Set<string>();
  readonly changedUsers = new Set<string>();
  responsesRead = 0;
  /** The responses read in this run that yielded nothing, each with why. */
  readonly problems: { name: string; problem: ResponseProblem }[] = [];
  /** Sightings of a user that carried an id and no field, which give no row. */
  bareUsers = 0;

  constructor(private readonly db: Database) {
    const rows: unknown[] = db.prepare("SELECT name, archived_at, subject FROM responses").all();
    for (const row of rows) {
      const parsed = StampRowSchema.parse(row);
      if (parsed.archived_at !== null) {
        this.stamps.set(parsed.name, {
          at: parsed.archived_at,
          ...(parsed.subject === null ? {} : { subject: parsed.subject }),
        });
      }
    }
  }

  /** The names of every response the index has read, whatever it yielded. */
  indexedNames(): Set<string> {
    const rows: unknown[] = this.db.prepare("SELECT name FROM responses").all();
    return new Set(rows.map((row) => z.object({ name: z.string() }).parse(row).name));
  }

  private readonly stampOf: StampOf = (response) => {
    const stamp = this.stamps.get(response);
    if (!stamp) {
      throw new Error("the index names a response it has no record of");
    }
    return stamp;
  };

  private context<F>(id: string, strengths: FieldStrengths<F>) {
    return { id, stampOf: this.stampOf, strengths };
  }

  /** A response file that could not be read as a record. It is not read again. */
  addUnreadable(name: string): void {
    this.batch.responses.push({
      name,
      archivedAt: null,
      kind: null,
      status: null,
      subject: null,
      problem: ResponseProblem.Unreadable,
    });
    this.responsesRead += 1;
    this.problems.push({ name, problem: ResponseProblem.Unreadable });
  }

  /** A response whose request is not one the index reads, kept so it is not read again. */
  addUnindexed(name: string, archivedAt: string, status: number): void {
    this.batch.responses.push({
      name,
      archivedAt,
      kind: null,
      status,
      subject: null,
      problem: null,
    });
    this.responsesRead += 1;
  }

  add(name: string, archivedAt: string, status: number, facts: ResponseFacts): void {
    const batch = this.batch;
    this.stamps.set(name, {
      at: archivedAt,
      ...(facts.subject === undefined ? {} : { subject: facts.subject }),
    });
    batch.responses.push({
      name,
      archivedAt,
      kind: facts.kind,
      status,
      subject: facts.subject ?? null,
      problem: facts.problem ?? null,
    });
    this.responsesRead += 1;
    if (facts.problem !== undefined) {
      this.problems.push({ name, problem: facts.problem });
    }

    for (const tweet of facts.sightings.tweets) {
      const seen = sightingState(facts.route, tweet.fields, name, archivedAt);
      const current = batch.tweets.get(tweet.id);
      batch.tweets.set(
        tweet.id,
        current ? mergeStates(current, seen, this.context(tweet.id, TWEET_STRENGTHS)) : seen,
      );
      batch.sightings.push({ tweetId: tweet.id, response: name });
      for (const rendition of tweet.renditions) {
        const key = `${tweet.id}\n${rendition.imageUrl}\n${rendition.url}`;
        const held = batch.renditions.get(key);
        if (!held || newerResponse(name, held.response, this.stampOf) === name) {
          batch.renditions.set(key, { tweetId: tweet.id, rendition, response: name });
        }
      }
    }
    for (const user of facts.sightings.users) {
      // A user shown by id alone, as a follow page can list one, has nothing to put in a row.
      if (Object.keys(user.fields).length === 0) {
        this.bareUsers += 1;
        continue;
      }
      const seen = sightingState(facts.route, user.fields, name, archivedAt);
      const current = batch.users.get(user.id);
      batch.users.set(
        user.id,
        current ? mergeStates(current, seen, this.context(user.id, {})) : seen,
      );
    }
    for (const tombstone of facts.sightings.tombstones) {
      const seen: TombstoneState = {
        kind: tombstone.kind,
        ...(tombstone.reason === undefined ? {} : { reason: tombstone.reason }),
        route: facts.route,
        response: name,
      };
      const current = batch.tombstones.get(tombstone.tweetId);
      batch.tombstones.set(
        tombstone.tweetId,
        current ? betterTombstone(current, seen, this.stampOf) : seen,
      );
    }
    if (facts.conversationOf !== undefined) {
      const current = batch.details.get(facts.conversationOf);
      batch.details.set(
        facts.conversationOf,
        current === undefined ? name : newerResponse(current, name, this.stampOf),
      );
    }
    if (facts.embedOutcome !== undefined && facts.subject !== undefined) {
      const current = batch.embedAnswers.get(facts.subject);
      if (!current || newerResponse(name, current.response, this.stampOf) === name) {
        batch.embedAnswers.set(facts.subject, { outcome: facts.embedOutcome, response: name });
      }
    }
    if (facts.followPage) {
      batch.followPages.push({ response: name, ...facts.followPage });
    }
  }

  /** How many tweet sightings the open batch holds, for deciding when to flush. */
  get pending(): number {
    return this.batch.sightings.length + this.batch.responses.length;
  }

  /** Merges the open batch into the stored rows, in one transaction. */
  flush(): void {
    const batch = this.batch;
    this.batch = emptyBatch();
    this.db.transaction(() => {
      this.writeResponses(batch);
      this.writeTweets(batch);
      this.writeUsers(batch);
      this.writeTombstones(batch);
      this.writeNewest(batch);
      this.writeFollowPages(batch);
    })();
  }

  private writeResponses(batch: Batch): void {
    const insert = this.db.prepare(
      "INSERT INTO responses (name, archived_at, kind, status, subject, problem) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const row of batch.responses) {
      insert.run(row.name, row.archivedAt, row.kind, row.status, row.subject, row.problem);
    }
  }

  private writeTweets(batch: Batch): void {
    const select = this.db.prepare("SELECT * FROM tweets WHERE id = ?");
    let upsert: Statement | undefined;
    for (const [id, seen] of batch.tweets) {
      const stored: unknown = select.get(id);
      const state =
        stored === null
          ? seen
          : mergeStates(
              tweetStateOf(TweetRowSchema.parse(stored)),
              seen,
              this.context(id, TWEET_STRENGTHS),
            );
      const row = tweetRowOf(id, state, this.stampOf);
      if (stored !== null && sameRow(z.record(z.string(), z.unknown()).parse(stored), row)) {
        continue;
      }
      upsert ??= upsertById(this.db, "tweets", row);
      upsert.run(bindings(row));
      this.changedTweets.add(id);
    }
    const insertSighting = this.db.prepare(
      "INSERT OR IGNORE INTO sightings (tweet_id, response) VALUES (?, ?)",
    );
    for (const sighting of batch.sightings) {
      insertSighting.run(sighting.tweetId, sighting.response);
    }
    const selectRendition = this.db.prepare(
      "SELECT response FROM video_renditions WHERE tweet_id = ? AND image_url = ? AND url = ?",
    );
    const upsertRendition = this.db.prepare(
      `INSERT INTO video_renditions
         (tweet_id, image_url, url, content_type, bitrate, width, height, response)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(tweet_id, image_url, url) DO UPDATE SET content_type = excluded.content_type,
         bitrate = excluded.bitrate, width = excluded.width, height = excluded.height,
         response = excluded.response`,
    );
    for (const { tweetId, rendition, response } of batch.renditions.values()) {
      const stored: unknown = selectRendition.get(tweetId, rendition.imageUrl, rendition.url);
      const held = stored === null ? undefined : ResponseColumnSchema.parse(stored).response;
      if (held !== undefined && newerResponse(held, response, this.stampOf) === held) {
        continue;
      }
      upsertRendition.run(
        tweetId,
        rendition.imageUrl,
        rendition.url,
        rendition.contentType ?? null,
        rendition.bitrate ?? null,
        rendition.width ?? null,
        rendition.height ?? null,
        response,
      );
    }
  }

  private writeUsers(batch: Batch): void {
    const select = this.db.prepare("SELECT * FROM users WHERE id = ?");
    let upsert: Statement | undefined;
    for (const [id, seen] of batch.users) {
      const stored: unknown = select.get(id);
      const state =
        stored === null
          ? seen
          : mergeStates(userStateOf(UserRowSchema.parse(stored)), seen, this.context(id, {}));
      const row = userRowOf(id, state, this.stampOf);
      if (stored !== null && sameRow(z.record(z.string(), z.unknown()).parse(stored), row)) {
        continue;
      }
      upsert ??= upsertById(this.db, "users", row);
      upsert.run(bindings(row));
      this.changedUsers.add(id);
    }
  }

  private writeTombstones(batch: Batch): void {
    const select = this.db.prepare(
      "SELECT kind, reason, route, response FROM tombstones WHERE tweet_id = ?",
    );
    const upsert = this.db.prepare(
      `INSERT INTO tombstones (tweet_id, kind, reason, observed_at, route, response)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(tweet_id) DO UPDATE SET kind = excluded.kind, reason = excluded.reason,
         observed_at = excluded.observed_at, route = excluded.route, response = excluded.response`,
    );
    for (const [tweetId, seen] of batch.tombstones) {
      const stored: unknown = select.get(tweetId);
      const held = stored === null ? undefined : TombstoneRowSchema.parse(stored);
      const best = held
        ? betterTombstone(
            {
              kind: held.kind,
              ...(held.reason === null ? {} : { reason: held.reason }),
              route: held.route,
              response: held.response,
            },
            seen,
            this.stampOf,
          )
        : seen;
      if (held?.response === best.response) {
        continue;
      }
      upsert.run(
        tweetId,
        best.kind,
        best.reason ?? null,
        this.stampOf(best.response).at,
        best.route,
        best.response,
      );
    }
  }

  /** The facts the newest response decides whole: conversations and embed answers. */
  private writeNewest(batch: Batch): void {
    const selectDetail = this.db.prepare("SELECT response FROM details WHERE tweet_id = ?");
    const upsertDetail = this.db.prepare(
      `INSERT INTO details (tweet_id, observed_at, response) VALUES (?, ?, ?)
       ON CONFLICT(tweet_id) DO UPDATE SET observed_at = excluded.observed_at,
         response = excluded.response`,
    );
    for (const [tweetId, response] of batch.details) {
      const stored: unknown = selectDetail.get(tweetId);
      const held = stored === null ? undefined : ResponseColumnSchema.parse(stored).response;
      if (held === undefined || newerResponse(response, held, this.stampOf) !== held) {
        upsertDetail.run(tweetId, this.stampOf(response).at, response);
      }
    }
    const selectAnswer = this.db.prepare("SELECT response FROM embed_answers WHERE tweet_id = ?");
    const upsertAnswer = this.db.prepare(
      `INSERT INTO embed_answers (tweet_id, outcome, observed_at, response) VALUES (?, ?, ?, ?)
       ON CONFLICT(tweet_id) DO UPDATE SET outcome = excluded.outcome,
         observed_at = excluded.observed_at, response = excluded.response`,
    );
    for (const [tweetId, answer] of batch.embedAnswers) {
      const stored: unknown = selectAnswer.get(tweetId);
      const held = stored === null ? undefined : ResponseColumnSchema.parse(stored).response;
      if (held === undefined || newerResponse(answer.response, held, this.stampOf) !== held) {
        upsertAnswer.run(
          tweetId,
          answer.outcome,
          this.stampOf(answer.response).at,
          answer.response,
        );
      }
    }
  }

  private writeFollowPages(batch: Batch): void {
    const insert = this.db.prepare(
      "INSERT INTO follow_pages (response, position, list, user_id) VALUES (?, ?, ?, ?)",
    );
    for (const page of batch.followPages) {
      for (const [position, userId] of page.userIds.entries()) {
        insert.run(page.response, position, page.list, userId);
      }
    }
  }
}
