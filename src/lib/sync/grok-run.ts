import { sortBy, uniq } from "es-toolkit";
import type { GrokAnswer, GrokReader } from "../grok-com.js";
import {
  type ListedChat,
  needsReread,
  parseChatMessages,
  parseListPage,
  readGrokAccount,
  readStoredChats,
  type StoredChat,
  writeChat,
  writeGrokAccount,
} from "../store/grok-chats.js";
import type { StorePaths } from "../store/location.js";
import type { TwitterClientGrokMethods } from "../twitter-client-grok.js";
import type { EmbedRoute } from "./embed-route.js";
import type { withIndexCopy } from "./index-port.js";
import { SyncOutcome } from "./outcome.js";
import { GROK_SPACING, nextSendAt } from "./pacing.js";
import { DAY_MS, grokRequestsInWindow, type SyncState, type SyncStateStore } from "./state.js";
import { GateRefusal, outcomeOfStop, type SyncGate } from "./sync-gate.js";
import { type AccountReader, verifyAccount } from "./verify-account.js";

/**
 * One run of `bird sync grok`: a key from X, the whole list of chats from grok.com, the chats that
 * are new or have changed, then the posts they are about that the store lacks. The key request goes
 * through the run's gate like any logged-in request. grok.com's go through `ask`, which has limits
 * of its own, and nothing grok.com answers touches Twitter's halt. The key lives in the reader this
 * run makes with it, and the run's errors name a step and an HTTP status, never what an answer said.
 */

/** Requests to grok.com allowed in any 24 hours. */
export const GROK_DAILY_REQUESTS = 100;
/** Logged-in requests to X allowed in any 24 hours: a run sends one, the first run two. */
export const GROK_TWITTER_DAILY_REQUESTS = 10;
/** This many chats in a row that can't be read end the run. */
const FAILURES_BEFORE_STOP = 3;
/** grok.com refusing the key or the pace; asking again in the same run would only press on. */
const REFUSALS = new Set([401, 403, 429]);

export type GrokReport = {
  outcome: SyncOutcome;
  detail?: string;
  grok: {
    /** Chats had inside X in the list, chats had elsewhere, and entries that can't be read. */
    listed: number;
    elsewhere: number;
    unreadable: number;
    /** Chats stored for the first time, and stored again because they changed. */
    added: number;
    updated: number;
    /** Chats new or changed that this run didn't store, `failed` of them because a read failed. */
    left: number;
    failed: number;
    /** Posts the chats are about that the store lacked, and how many of them got an answer. */
    posts: { missing: number; answered: number };
    requests: { twitter: number; grok: number; embed: number };
  };
};

export type GrokDeps = {
  paths: StorePaths;
  gate: SyncGate;
  state: SyncStateStore;
  /** The reader for the signed-in account; undefined without credentials. */
  reader: () => Promise<(AccountReader & TwitterClientGrokMethods) | undefined>;
  /** grok.com, read with a key. */
  grok: (key: string) => GrokReader;
  embed: EmbedRoute;
  withIndexCopy: typeof withIndexCopy;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  stopRequested: () => boolean;
  holdsStore: () => boolean;
};

/** Ends the run where it is. What it has stored stays. */
class RunEnd extends Error {
  constructor(
    readonly outcome: SyncOutcome,
    readonly detail: string,
  ) {
    super(detail);
    this.name = "RunEnd";
  }
}

/**
 * When the next run may ask grok.com for anything, if not at once: a day after the last request an
 * earlier one sent. A run so starts with its whole cap, and a job can start often to run daily.
 */
export function nextGrokRun(state: SyncState, now: Date): Date | undefined {
  const last = grokRequestsInWindow(state, now).at(-1);
  return last === undefined ? undefined : new Date(Date.parse(last) + DAY_MS);
}

export class GrokRun {
  private listed = 0;
  private elsewhere = 0;
  private unreadable = 0;
  private added = 0;
  private updated = 0;
  private wanted = 0;
  private failed = 0;
  private sent = 0;
  private readonly posts = { missing: 0, answered: 0 };

  constructor(private readonly deps: GrokDeps) {}

  async execute(): Promise<GrokReport> {
    const { state, now, gate, embed } = this.deps;
    const end = await this.collect();
    const result = { outcome: end.outcome, ...(end.detail ? { detail: end.detail } : {}) };
    if (this.deps.holdsStore()) {
      state.setLastRun({ ...result, at: now().toISOString() });
    }
    return {
      ...result,
      grok: {
        listed: this.listed,
        elsewhere: this.elsewhere,
        unreadable: this.unreadable,
        added: this.added,
        updated: this.updated,
        left: this.wanted - this.added - this.updated,
        failed: this.failed,
        posts: this.posts,
        requests: { twitter: gate.sent, grok: this.sent, embed: embed.requests },
      },
    };
  }

  private async collect(): Promise<{ outcome: SyncOutcome; detail?: string }> {
    try {
      const grok = await this.open();
      const stored = readStoredChats(this.deps.paths);
      const ended = await this.readChats(grok, stored).then(
        () => undefined,
        (error: unknown) => {
          if (error instanceof RunEnd) {
            return error;
          }
          throw error;
        },
      );
      // The posts come from another site, so nothing about grok.com holds them back.
      try {
        await this.fetchPosts(stored);
      } catch (error) {
        // The first error is the run's outcome; a spent cap is none.
        if (ended?.outcome !== SyncOutcome.Error) {
          throw error;
        }
      }
      if (ended) {
        return ended;
      }
      const skipped = `chats that couldn't be read, left for the next run: ${this.failed}`;
      return { outcome: SyncOutcome.Complete, ...(this.failed > 0 ? { detail: skipped } : {}) };
    } catch (error) {
      if (error instanceof RunEnd) {
        return error;
      }
      const detail = error instanceof Error ? error.message : String(error);
      return { outcome: SyncOutcome.Error, detail };
    }
  }

  /** grok.com with a fresh key, once the key is known to open the account the store's chats are of. */
  private async open(): Promise<GrokReader> {
    const { paths, gate } = this.deps;
    const account = readGrokAccount(paths);
    const reader = await this.deps.reader();
    if (!reader) {
      throw new RunEnd(SyncOutcome.Error, "missing credentials");
    }
    const stopped = (detail: string): RunEnd =>
      gate.stop
        ? new RunEnd(outcomeOfStop(gate.stop), gate.stop.detail)
        : new RunEnd(SyncOutcome.Error, detail);
    if (account === undefined) {
      try {
        await verifyAccount({ gate, reader, paths });
      } catch (error) {
        throw stopped(error instanceof Error ? error.message : String(error));
      }
    }
    const { result: answer } = await gate.during({ label: "grok key" }, async () => {
      try {
        return await reader.getGrokKey();
      } catch (error) {
        const why = error instanceof GateRefusal ? error.detail : "no answer";
        throw stopped(`the request for a Grok key: ${why}`);
      }
    });
    // X can send a key and a lock in one answer; the lock counts.
    if (!answer.success || gate.stop) {
      throw stopped(
        `the request for a Grok key: no key in the answer (HTTP ${answer.success ? 200 : answer.status})`,
      );
    }
    if (account !== undefined && account !== answer.grokUserId) {
      const detail = "the key opens another Grok account than the one the stored chats belong to";
      throw new RunEnd(SyncOutcome.Error, detail);
    }
    this.requireGoing();
    if (account === undefined) {
      writeGrokAccount(paths, answer.grokUserId);
    }
    return this.deps.grok(answer.key);
  }

  /** Ends the run on a stop signal, or once another process holds the store. */
  private requireGoing(): void {
    if (this.deps.stopRequested()) {
      throw new RunEnd(SyncOutcome.Error, "stopped by a signal");
    }
    if (!this.deps.holdsStore()) {
      throw new RunEnd(SyncOutcome.Error, "another process took the store's lock");
    }
  }

  /**
   * Sends one request to grok.com, spaced from the last and counted before it goes out. Returns the
   * body of a 200, or what went wrong in words and whether that was a refusal, which ends the run.
   */
  private async ask(
    step: string,
    send: () => Promise<GrokAnswer>,
  ): Promise<{ body: string } | { failure: string; refused: boolean }> {
    const { state, now, sleep, random } = this.deps;
    this.requireGoing();
    const sentBefore = grokRequestsInWindow(state.current, now());
    if (sentBefore.length >= GROK_DAILY_REQUESTS) {
      const detail = `${GROK_DAILY_REQUESTS} requests sent to grok.com in the last 24 hours`;
      throw new RunEnd(SyncOutcome.Budget, detail);
    }
    const last = sentBefore.at(-1);
    const wait =
      nextSendAt(last === undefined ? undefined : Date.parse(last), GROK_SPACING, random()) -
      now().getTime();
    if (wait > 0) {
      await sleep(wait);
      this.requireGoing();
    }
    state.recordGrokRequest(now());
    this.sent += 1;
    const answer = await send();
    this.requireGoing();
    if (answer.status === undefined) {
      return { failure: `${step}: no answer`, refused: false };
    }
    if (REFUSALS.has(answer.status)) {
      return { failure: `${step}: grok.com refused it (HTTP ${answer.status})`, refused: true };
    }
    return answer.status === 200
      ? { body: answer.body }
      : { failure: `${step}: HTTP ${answer.status}`, refused: false };
  }

  /** The whole list, each chat once. A list that can't be read to its end ends the run. */
  private async readList(grok: GrokReader): Promise<ListedChat[]> {
    const chats = new Map<string, ListedChat>();
    const asked = new Set<string>();
    let pageToken: string | undefined;
    for (;;) {
      const answer = await this.ask("the list of chats", () => grok.listPage(pageToken));
      if ("failure" in answer) {
        throw new RunEnd(SyncOutcome.Error, answer.failure);
      }
      const page = parseListPage(answer.body);
      if (!page) {
        throw new RunEnd(SyncOutcome.Error, "the list of chats: HTTP 200 without a list");
      }
      for (const chat of page.chats) {
        // A chat that changes while the list is read can move to another page; the first is newer.
        if (!chats.has(chat.conversationId)) {
          chats.set(chat.conversationId, chat);
        }
      }
      this.listed = chats.size;
      this.elsewhere += page.elsewhere;
      this.unreadable += page.unreadable;
      pageToken = page.nextPageToken;
      if (pageToken === undefined) {
        return [...chats.values()];
      }
      if (asked.has(pageToken)) {
        throw new RunEnd(SyncOutcome.Error, "the list of chats: a page came up twice");
      }
      asked.add(pageToken);
    }
  }

  /**
   * Reads the chats never stored, then the changed ones, adding each to `stored`. Those an earlier
   * run couldn't read come last, or a few that never can be read would keep a run from the rest.
   */
  private async readChats(grok: GrokReader, stored: Map<string, StoredChat>): Promise<void> {
    const { paths, state, now } = this.deps;
    const listed = await this.readList(grok);
    const fresh = listed.filter((chat) => !stored.has(chat.conversationId));
    const changed = listed.filter((chat) => {
      const copy = stored.get(chat.conversationId);
      return copy !== undefined && needsReread(chat, copy);
    });
    this.wanted = fresh.length + changed.length;
    let failuresInARow = 0;
    const failures = state.current.attempts;
    const wanted = sortBy(
      [...fresh, ...changed],
      [({ conversationId }) => failures[conversationId]?.count ?? 0],
    );
    for (const chat of wanted) {
      const id = chat.conversationId;
      const answer = await this.ask("a chat", () => grok.chat(id));
      const isNew = !stored.has(id);
      const parsed = "body" in answer ? parseChatMessages(answer.body) : undefined;
      // A chat with no messages has nothing to put in place of a stored one.
      const messages = isNew || parsed?.responses.length ? parsed : undefined;
      if ("failure" in answer || !messages) {
        state.noteAttempt(id, now());
        this.failed += 1;
        if ("failure" in answer && answer.refused) {
          throw new RunEnd(SyncOutcome.Error, answer.failure);
        }
        failuresInARow += 1;
        if (failuresInARow === FAILURES_BEFORE_STOP) {
          const why = "failure" in answer ? answer.failure : "a chat: HTTP 200 without messages";
          const detail = `${FAILURES_BEFORE_STOP} chats in a row couldn't be read; the last: ${why}`;
          throw new RunEnd(SyncOutcome.Error, detail);
        }
        continue;
      }
      failuresInARow = 0;
      stored.set(id, writeChat(paths, chat, answer.body, messages, now()));
      state.clearAttempt(id);
      if (isNew) {
        this.added += 1;
      } else {
        this.updated += 1;
      }
    }
  }

  /**
   * Asks the embed endpoint for every post a stored chat is about that the index knows nothing of.
   * The answers go to the archive, and the next `bird sync` indexes them.
   */
  private async fetchPosts(stored: ReadonlyMap<string, StoredChat>): Promise<void> {
    const { paths, embed } = this.deps;
    const ids = uniq([...stored.values()].flatMap((chat) => chat.postId ?? []));
    const missing = this.deps.withIndexCopy(paths.root, (facts) =>
      ids.filter((id) => facts(id) === undefined),
    );
    this.posts.missing = missing.length;
    for (const id of missing) {
      this.requireGoing();
      if (embed.closed) {
        return;
      }
      if (await embed.ask(id)) {
        this.posts.answered += 1;
      }
    }
  }
}
