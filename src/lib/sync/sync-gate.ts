import { ACCOUNT_CHECK_URL } from "../account-check.js";
import { describeHalt, readHalt } from "../halt.js";
import { haltOnEvidence, QUERY_ID_SCRAPE, type RequestGate, type Send } from "../request-gate.js";
import {
  archiveEntryOf,
  findArchiveEntry,
  isArchived,
  newArchiveId,
  operationOf,
  readArchiveEntry,
  writeArchiveEntry,
} from "../response-archive.js";
import { storePaths } from "../store/location.js";
import { recordRequest } from "../store/request-record.js";
import { pickCaptureHeaders } from "../twitter-client-page-request.js";
import { accountRequests } from "./account-requests.js";
import { afterError, afterResponse, isStopped, newPace, nextSendAt, type Pace } from "./pacing.js";
import { capLeft, type SyncStateStore } from "./state.js";

/**
 * The gate every logged-in request of a sync run passes through. It is the one place that holds
 * the run to its limits: only reads are sent, none while the halt is in force, none beyond its
 * own rolling cap or once the whole account reached its limit, each recorded before it is sent and
 * spaced from the last, and each response read for a lock, then archived, before the run acts on
 * it. Once a limit stops the run the gate refuses everything after, so no retry inside the client
 * can send one more request.
 */

/** Why a run sends nothing further. */
export enum StopReason {
  /** Sync's rolling cap is spent, or the whole account reached its limit. */
  Budget = "budget",
  /** The halt is in force. */
  Halted = "halted",
  /** A stop signal arrived. */
  Signal = "signal",
  /** Something the run can't continue past: an unarchived response, a lost lock, a refused request. */
  Failed = "failed",
}

export type Stop = { reason: StopReason; detail: string };

/** A request the gate refused before sending it. */
export class GateRefusal extends Error {
  constructor(readonly detail: string) {
    super(`bird sync: request refused: ${detail}`);
    this.name = "GateRefusal";
  }
}

/** One response the gate let through: its archive record, when the response is one bird archives. */
export type GateResponse = { name: string | undefined; operation: string; status: number };

const READ_OPERATIONS = new Set(["Likes", "Bookmarks", "TweetDetail", "Following"]);
const FOLLOWERS_PATH = /^\/(?:i\/api\/)?1\.1\/followers\/list\.json$/;
const TWITTER_HOSTS = new Set(["x.com", "twitter.com", "api.twitter.com"]);
const GRAPHQL_PATH = /^\/i\/api\/graphql\/[^/]+\/([A-Za-z]+)$/;

/** What a request sync may send is: the account check, or a read of a list or a conversation. */
export enum ReadKind {
  AccountCheck = "account check",
  List = "list or conversation read",
}

/**
 * The kind of read a request is, or undefined for anything else. Sync sends nothing that isn't
 * one of these, so no path through it can like, bookmark, post, follow or message.
 */
export function readKindOf(url: string, init: RequestInit): ReadKind | undefined {
  const parsed = ((): URL | undefined => {
    try {
      return new URL(url);
    } catch {
      return undefined;
    }
  })();
  if (!parsed || parsed.protocol !== "https:" || !TWITTER_HOSTS.has(parsed.hostname)) {
    return undefined;
  }
  const method = (init.method ?? "GET").toUpperCase();
  const operation = GRAPHQL_PATH.exec(parsed.pathname)?.[1];
  if (operation !== undefined) {
    if (!READ_OPERATIONS.has(operation)) {
      return undefined;
    }
    // TweetDetail alone is also asked by POST, when a query ID answers 404 to the GET.
    return method === "GET" || (method === "POST" && operation === "TweetDetail")
      ? ReadKind.List
      : undefined;
  }
  if (method !== "GET") {
    return undefined;
  }
  if (url === ACCOUNT_CHECK_URL) {
    return ReadKind.AccountCheck;
  }
  return FOLLOWERS_PATH.test(parsed.pathname) ? ReadKind.List : undefined;
}

export type SyncGateDeps = {
  root: string;
  state: SyncStateStore;
  lock: { isHeld(): boolean };
  /** Logged-in requests allowed in any 24 hours. */
  cap: number;
  /** Logged-in requests by any bird command in the last 24 hours at which sync sends none. */
  accountCap: number;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  stopRequested: () => boolean;
  /** `--resume`: the account check may be sent while the halt is in force. */
  accountCheckWhileHalted: boolean;
};

const WAIT_SLICE_MS = 5000;

export class SyncGate implements RequestGate {
  /** Set once the run may send nothing further; every later request is refused. */
  stop: Stop | undefined;
  private purpose = "run";
  private requestsLeft: (() => number) | undefined;
  private collected: GateResponse[] = [];
  /** Logged-in requests this run has counted against the cap. */
  sent = 0;
  private readonly paces = new Map<string, Pace>();

  constructor(private readonly deps: SyncGateDeps) {}

  /**
   * Runs `work`, labelling the requests it sends with `purpose`, and returns the responses that
   * arrived during it, in order. `requestsLeft` is the purpose's own allowance: every request, a
   * retry included, is refused once none is left.
   */
  async during<T>(
    purpose: { label: string; requestsLeft?: () => number },
    work: () => Promise<T>,
  ): Promise<{ result: T; responses: GateResponse[] }> {
    this.purpose = purpose.label;
    this.requestsLeft = purpose.requestsLeft;
    this.collected = [];
    const result = await work();
    return { result, responses: this.collected };
  }

  /** Whether an endpoint backed off so often that this run asks nothing more of it. */
  endpointStopped(operation: string): boolean {
    return isStopped(this.paces.get(operation) ?? newPace());
  }

  private latch(reason: StopReason, detail: string): never {
    this.stop ??= { reason, detail };
    throw new GateRefusal(detail);
  }

  /** Ends the run when another process holds the store: nothing more is sent or written. */
  private requireLock(): void {
    if (!this.deps.lock.isHeld()) {
      this.latch(StopReason.Failed, "another process took the store's lock");
    }
  }

  /**
   * Whether anything may be sent now, `kind` undefined for a query-ID scrape: the run isn't
   * stopped, it still holds the store, no halt is in force, and sync's cap and the account's limit
   * have room.
   */
  private admitAny(kind: ReadKind | undefined): void {
    if (this.stop) {
      throw new GateRefusal(this.stop.detail);
    }
    if (this.deps.stopRequested()) {
      this.latch(StopReason.Signal, "stopped by a signal");
    }
    this.requireLock();
    const halt = readHalt(this.deps.root);
    if (halt && !(this.deps.accountCheckWhileHalted && kind === ReadKind.AccountCheck)) {
      this.latch(StopReason.Halted, describeHalt(halt));
    }
    if (capLeft(this.deps.state.current.requests, this.deps.now(), this.deps.cap) <= 0) {
      this.latch(StopReason.Budget, `${this.deps.cap} requests sent in the last 24 hours`);
    }
    const account = this.accountTotal();
    if (account >= this.deps.accountCap) {
      this.latch(
        StopReason.Budget,
        `the account made ${account} logged-in requests in the last 24 hours, at or over its limit of ${this.deps.accountCap}`,
      );
    }
    if ((this.requestsLeft?.() ?? 1) <= 0) {
      throw new GateRefusal(`${this.purpose} has no request left today`);
    }
  }

  /** Every bird command's logged-in requests of the last 24 hours. Uncounted, nothing is sent. */
  private accountTotal(): number {
    const { root, state, now } = this.deps;
    try {
      return accountRequests(storePaths(root), state.current.requests, now()).total;
    } catch (error) {
      return this.latch(
        StopReason.Failed,
        `the account's requests could not be counted: ${String(error)}`,
      );
    }
  }

  /** The checks every request passes before it is counted: none of them spends anything. */
  private admit(kind: ReadKind | undefined, operation: string, isGet: boolean): void {
    if (kind === undefined) {
      if (!isGet) {
        // Nothing in sync writes to the account; a write reaching the gate ends the run.
        this.latch(StopReason.Failed, `${operation} is not a read`);
      }
      // The client's fallbacks reach for other endpoints; sync does without them.
      throw new GateRefusal(`${operation} is not a read sync sends`);
    }
    this.admitAny(kind);
    if (this.endpointStopped(operation)) {
      throw new GateRefusal(`${operation} failed too often in this run`);
    }
  }

  private async waitUntil(time: number): Promise<void> {
    for (;;) {
      const left = time - this.deps.now().getTime();
      if (left <= 0) {
        return;
      }
      if (this.deps.stopRequested()) {
        this.latch(StopReason.Signal, "stopped by a signal");
      }
      await this.deps.sleep(Math.min(left, WAIT_SLICE_MS));
    }
  }

  /** Waits until a request may follow the last one sync sent, this run's or an earlier one's. */
  private async waitForTurn(notBefore: number): Promise<void> {
    const last = this.deps.state.current.requests.at(-1);
    const spaced = nextSendAt(last && Date.parse(last.at), this.deps.random());
    await this.waitUntil(Math.max(spaced, notBefore));
  }

  /**
   * Counts a request against the cap in sync's state, and against the account's limit in the
   * request record, at the same time. One that can't be recorded in both isn't sent.
   */
  private record(id: string, operation: string): void {
    const at = this.deps.now();
    try {
      this.deps.state.recordRequest({
        id,
        at: at.toISOString(),
        operation,
        purpose: this.purpose,
      });
      recordRequest(storePaths(this.deps.root).requests, operation, at);
    } catch (error) {
      this.latch(StopReason.Failed, `the request could not be recorded: ${String(error)}`);
    }
    this.sent += 1;
  }

  /** Saves a response bird archives, and returns its record's name. One that can't be ends the run. */
  private archive(
    url: string,
    init: RequestInit,
    response: Response,
    body: string,
    { id, at }: { id: string; at: Date },
  ): string | undefined {
    if (!isArchived(url)) {
      return undefined;
    }
    try {
      return writeArchiveEntry(
        storePaths(this.deps.root).archive,
        archiveEntryOf(url, init, response, body, at),
        id,
      );
    } catch (error) {
      return this.latch(StopReason.Failed, `a response could not be archived: ${String(error)}`);
    }
  }

  async request(url: string, init: RequestInit, send: Send): Promise<Response> {
    const operation = operationOf(url);
    const kind = readKindOf(url, init);
    const isGet = (init.method ?? "GET").toUpperCase() === "GET";
    this.admit(kind, operation, isGet);
    const pace = this.paceOf(operation);
    await this.waitForTurn(pace.notBefore);
    // A wait can last a rate-limit window: the halt, the lock and the limits are checked again.
    this.admit(kind, operation, isGet);
    const id = newArchiveId();
    this.record(id, operation);

    const answer = await (async (): Promise<{ response: Response; body: string } | undefined> => {
      try {
        // A redirect would be a second request, uncounted, to a URL nothing checked.
        const response = await send(url, { ...init, redirect: "manual" });
        return { response, body: await response.clone().text() };
      } catch {
        return undefined;
      }
    })();
    const at = this.deps.now();
    if (!answer) {
      this.paces.set(operation, afterError(pace, at.getTime()));
      throw new Error(`${operation}: no response`);
    }
    const { response, body } = answer;

    // The halt comes first: a response that can't be archived must still stop every command.
    try {
      if (haltOnEvidence(this.deps.root, url, response.status, body, at)) {
        this.stop ??= { reason: StopReason.Halted, detail: "this run set the halt" };
      }
    } catch (error) {
      this.latch(StopReason.Failed, `the halt could not be written: ${String(error)}`);
    }
    const name = this.archive(url, init, response, body, { id, at });
    this.requireLock();
    if (name !== undefined) {
      try {
        this.deps.state.markAnswered(id, name);
      } catch (error) {
        this.latch(StopReason.Failed, `a response could not be recorded: ${String(error)}`);
      }
    }
    this.collected.push({ name, operation, status: response.status });
    this.paces.set(
      operation,
      afterResponse(
        pace,
        { status: response.status, headers: pickCaptureHeaders(response.headers) },
        at.getTime(),
      ),
    );
    return response;
  }

  /**
   * An endpoint's pace. Its first request in a run follows on from the last one an earlier run
   * sent, so starting again doesn't shorten a pause Twitter asked for.
   */
  private paceOf(operation: string): Pace {
    const held = this.paces.get(operation);
    if (held) {
      return held;
    }
    const last = this.deps.state.current.requests.findLast(
      (request) => request.operation === operation,
    );
    if (!last) {
      return newPace();
    }
    const { archive } = storePaths(this.deps.root);
    try {
      // A run killed just after it archived an answer didn't record which it was.
      const answered =
        last.answered ?? findArchiveEntry(archive, operation, last.id, new Date(last.at));
      if (answered !== undefined) {
        const answer = readArchiveEntry(archive, answered);
        return afterResponse(
          newPace(),
          { status: answer.status, headers: answer.rateLimit },
          Date.parse(answer.archivedAt),
        );
      }
    } catch {
      // The spacing holds without the answer.
    }
    return newPace();
  }

  /** A query-ID scrape with the account's cookies is a logged-in request: checked, spaced, counted. */
  async admitQueryIdScrape(): Promise<void> {
    this.admitAny(undefined);
    await this.waitForTurn(0);
    this.admitAny(undefined);
    this.record(newArchiveId(), QUERY_ID_SCRAPE);
  }
}
