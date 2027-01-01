import { existsSync, readFileSync } from "node:fs";
import { countBy, sumBy } from "es-toolkit";
import { z } from "zod";
import { writeJsonDurable } from "../store/files.js";
import { LedgerList, WalkKind } from "../store/ledger-schema.js";
import { FollowListName } from "./lists.js";
import { SyncOutcome } from "./outcome.js";

/**
 * A sync job's working state, `sync-state.json` for `bird sync` and a file of its own for each other
 * job: what the store itself can't show. The logged-in
 * requests sync sent in the last 24 hours, each recorded before it is sent; the embed endpoint's
 * hourly counts; the times of requests to grok.com; the walks still being read; attempt counts for fetches that didn't deliver; the
 * last run's outcome.
 */

const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const RequestRecordSchema = z.object({
  /** Chosen before the request is sent; the last part of its archive record's name. */
  id: z.string(),
  at: z.iso.datetime(),
  operation: z.string(),
  /** What the request was for: a walk's id, or a tweet's. */
  purpose: z.string(),
  /** The archive record of the response, once one arrived and was saved. */
  answered: z.string().optional(),
});
export type RequestRecord = z.output<typeof RequestRecordSchema>;

/**
 * A walk still being read: the pages it has recorded so far, every response included. Where it
 * goes on from is read from those pages, so no cursor is stored beside them.
 */
const OpenWalkSchema = z.object({
  id: z.string(),
  list: z.enum({ ...LedgerList, ...FollowListName }),
  kind: z.enum(WalkKind),
  startedAt: z.iso.datetime(),
  pages: z.array(z.string()),
});
export type OpenWalk = z.output<typeof OpenWalkSchema>;

const AttemptSchema = z.object({ count: z.number().int().positive(), lastAt: z.iso.datetime() });
export type Attempt = z.output<typeof AttemptSchema>;

const LastRunSchema = z.object({
  outcome: z.enum(SyncOutcome),
  at: z.iso.datetime(),
  detail: z.string().optional(),
});
export type LastRun = z.output<typeof LastRunSchema>;

const SyncStateSchema = z.object({
  version: z.literal(1),
  requests: z.array(RequestRecordSchema),
  /** Embed requests per clock hour, keyed by the hour's ISO prefix (`2026-12-27T19`). */
  embedHours: z.record(z.string(), z.number().int().nonnegative()),
  /** When requests went to grok.com, oldest first. They are the key's, not the Twitter session's. */
  grokRequests: z.array(z.iso.datetime()).optional(),
  openWalks: z.array(OpenWalkSchema),
  /** Fetches that were sent and didn't deliver, keyed by what they were for. */
  attempts: z.record(z.string(), AttemptSchema),
  lastRun: LastRunSchema.optional(),
});
export type SyncState = z.output<typeof SyncStateSchema>;

function emptyState(): SyncState {
  return { version: 1, requests: [], embedHours: {}, openWalks: [], attempts: {} };
}

/** The state file's content; a missing file is an empty state. Throws when the file is damaged. */
export function readState(file: string): SyncState {
  if (!existsSync(file)) {
    return emptyState();
  }
  return SyncStateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

/** The requests sent in the 24 hours up to `now`. */
export function requestsInWindow(requests: readonly RequestRecord[], now: Date): RequestRecord[] {
  const from = now.getTime() - DAY_MS;
  return requests.filter((request) => Date.parse(request.at) > from);
}

/** How many more logged-in requests the rolling cap allows at `now`. */
export function capLeft(requests: readonly RequestRecord[], now: Date, cap: number): number {
  return Math.max(0, cap - requestsInWindow(requests, now).length);
}

/** When requests went to grok.com in the 24 hours up to `now`, oldest first. */
export function grokRequestsInWindow(state: SyncState, now: Date): string[] {
  const from = now.getTime() - DAY_MS;
  return (state.grokRequests ?? []).filter((at) => Date.parse(at) > from);
}

export function countByOperation(requests: readonly RequestRecord[]): Record<string, number> {
  return countBy(requests, (request) => request.operation);
}

function hourKey(date: Date): string {
  return date.toISOString().slice(0, 13);
}

/**
 * Embed requests in the 24 hours up to `now`, counted by whole clock hours: the hour 24 hours
 * back counts in full, so the figure is never under the true one.
 */
export function embedRequestsInWindow(hours: Record<string, number>, now: Date): number {
  const from = hourKey(new Date(now.getTime() - DAY_MS));
  return sumBy(
    Object.entries(hours).filter(([hour]) => hour >= from),
    ([, count]) => count,
  );
}

/**
 * The state in memory, written through to its file on every change. A change that can't be
 * written throws before anything acts on it: a request that can't be recorded isn't sent. Only
 * the run that holds the store's lock writes.
 */
export class SyncStateStore {
  private state: SyncState;

  constructor(
    private readonly file: string,
    private readonly holdsStore: () => boolean,
  ) {
    this.state = readState(file);
  }

  get current(): SyncState {
    return this.state;
  }

  private write(next: SyncState): void {
    if (!this.holdsStore()) {
      // The file is another run's now; its count of requests must not be written over.
      throw new Error("another process took the store's lock");
    }
    writeJsonDurable(this.file, next);
    this.state = next;
  }

  /** Records a logged-in request about to be sent, dropping records older than the window. */
  recordRequest(record: RequestRecord): void {
    const now = new Date(record.at);
    this.write({
      ...this.state,
      requests: [...requestsInWindow(this.state.requests, now), record],
    });
  }

  markAnswered(id: string, response: string): void {
    this.write({
      ...this.state,
      requests: this.state.requests.map((request) =>
        request.id === id ? { ...request, answered: response } : request,
      ),
    });
  }

  /** Records an embed request about to be sent. */
  recordEmbedRequest(now: Date): void {
    const from = hourKey(new Date(now.getTime() - DAY_MS));
    const kept = Object.fromEntries(
      Object.entries(this.state.embedHours).filter(([hour]) => hour >= from),
    );
    const hour = hourKey(now);
    this.write({ ...this.state, embedHours: { ...kept, [hour]: (kept[hour] ?? 0) + 1 } });
  }

  /** Records a request about to be sent to grok.com, dropping records older than the window. */
  recordGrokRequest(now: Date): void {
    const grokRequests = [...grokRequestsInWindow(this.state, now), now.toISOString()];
    this.write({ ...this.state, grokRequests });
  }

  /** Records an open walk as it now stands, replacing its earlier record. */
  putOpenWalk(walk: OpenWalk): void {
    this.write({
      ...this.state,
      openWalks: [...this.state.openWalks.filter((open) => open.id !== walk.id), walk],
    });
  }

  dropOpenWalk(id: string): void {
    this.write({
      ...this.state,
      openWalks: this.state.openWalks.filter((open) => open.id !== id),
    });
  }

  noteAttempt(key: string, now: Date): void {
    const count = (this.state.attempts[key]?.count ?? 0) + 1;
    this.write({
      ...this.state,
      attempts: { ...this.state.attempts, [key]: { count, lastAt: now.toISOString() } },
    });
  }

  clearAttempt(key: string): void {
    if (!(key in this.state.attempts)) {
      return;
    }
    const attempts = Object.fromEntries(
      Object.entries(this.state.attempts).filter(([existing]) => existing !== key),
    );
    this.write({ ...this.state, attempts });
  }

  setLastRun(lastRun: LastRun): void {
    this.write({ ...this.state, lastRun });
  }
}
