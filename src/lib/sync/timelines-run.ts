import { describeHalt, readHalt } from "../halt.js";
import { homeOperation, HomePage, homePageTitle, type ReadIntervals } from "../home-page.js";
import { readArchiveEntry } from "../response-archive.js";
import type { StorePaths } from "../store/location.js";
import {
  appendTimelineRead,
  type FinishedRead,
  lastAnsweredRead,
  lastFinishedRead,
  ReadResult,
  readTimelineReads,
  type TimelineRead,
} from "../store/timelines.js";
import { readAccount } from "./ledger.js";
import { SyncOutcome } from "./outcome.js";
import { outcomeOfStop, type SyncGate } from "./sync-gate.js";
import { missedBetween, newestTweet, readTimelinePage } from "./timeline-page.js";
import { type AccountReader, verifyAccount } from "./verify-account.js";

/**
 * One run of `bird sync timelines`: a read of For You, then a read of Following, each when it is
 * due and recorded when it finishes or fails. A read stands only when every response it asked for was archived and
 * is a page; the two pages succeed or fail apart. Every request goes through the run's gate.
 */

export interface TimelinesReader extends AccountReader {
  /** Requests one page. What it shows is read from the archive; a failure's `error` is not. */
  getHomePage(
    page: HomePage,
    cursor?: string,
  ): Promise<{ success: true } | { success: false; error: string }>;
}

const MINUTE_MS = 60 * 1000;
/** The most a start is allowed for being off its time. */
const MOST_SLACK_MINUTES = 7.5;

/**
 * How much sooner than its interval a page is due, for a run that starts early after one that
 * started late. The job starts at the shorter of the two intervals, so half of that finds the
 * start nearest the time a page is due: any less could skip it, any more could take the one before.
 */
function slackMinutes(every: ReadIntervals): number {
  return Math.min(MOST_SLACK_MINUTES, Math.min(...Object.values(every)) / 2);
}

/**
 * The longest a read may take from its first response to its last. Its requests are seconds apart,
 * so a longer one usually spans a sleep, and its first page no longer joins what follows.
 */
const READ_SPAN_MINUTES = 5;
/** The pages of For You a read takes, and the most of Following one takes to meet the last read. */
const PAGES_DEEP = 3;

type PageReport =
  | { result: ReadResult.Finished; responses: number; missed?: FinishedRead["missed"] }
  | { result: ReadResult.Failed; cause: string }
  /** The page isn't due a read before `dueAt`, so nothing was sent. */
  | { result: "early"; dueAt: string };

export type TimelinesReport = {
  outcome: SyncOutcome;
  detail?: string;
  pages: Partial<Record<HomePage, PageReport>>;
  /** Logged-in requests the run sent. */
  sent: number;
};

export type TimelinesDeps = {
  paths: StorePaths;
  gate: SyncGate;
  /** The reader for the signed-in account; undefined without credentials. */
  reader: () => Promise<TimelinesReader | undefined>;
  every: ReadIntervals;
  now: () => Date;
};

export class TimelinesRun {
  private readonly pages: TimelinesReport["pages"] = {};
  private readonly startedAt: Date;

  constructor(private readonly deps: TimelinesDeps) {
    this.startedAt = deps.now();
  }

  async execute(): Promise<TimelinesReport> {
    const { paths, gate } = this.deps;
    const halt = readHalt(paths.root);
    if (halt) {
      return this.report(SyncOutcome.Halted, describeHalt(halt));
    }
    const due = Object.values(HomePage).filter((page) => !this.isEarly(page));
    if (due.length === 0) {
      return this.report(SyncOutcome.Complete, "neither page is due a read yet");
    }
    const ready = await this.prepare();
    for (const page of due) {
      this.record(
        page,
        ready.ok
          ? await this.read(page, ready.reader)
          : this.failed(ready.cause, gate.answered > 0),
      );
    }
    const failures = due.flatMap((page) => {
      const read = this.pages[page];
      return read?.result === ReadResult.Failed ? [`${homePageTitle(page)}: ${read.cause}`] : [];
    });
    if (failures.length === 0) {
      return this.report(SyncOutcome.Complete, undefined);
    }
    return this.report(
      gate.stop ? outcomeOfStop(gate.stop) : SyncOutcome.Error,
      failures.join("; "),
    );
  }

  private report(outcome: SyncOutcome, detail: string | undefined): TimelinesReport {
    return {
      outcome,
      ...(detail === undefined ? {} : { detail }),
      pages: this.pages,
      sent: this.deps.gate.sent,
    };
  }

  /**
   * Whether `page` isn't due a read yet, which the report then says. A failure Twitter answered
   * holds the next read back as a finished read does, so an endpoint that keeps failing is asked
   * no more often than one that works. One without an answer costs nothing to try again.
   */
  private isEarly(page: HomePage): boolean {
    const { paths, every } = this.deps;
    const last = lastAnsweredRead(readTimelineReads(paths, page));
    if (!last) {
      return false;
    }
    const dueAt = Date.parse(last.startedAt) + (every[page] - slackMinutes(every)) * MINUTE_MS;
    if (this.startedAt.getTime() >= dueAt) {
      return false;
    }
    this.pages[page] = { result: "early", dueAt: new Date(dueAt).toISOString() };
    return true;
  }

  /** The reader, once the store has an account: the first run checks and records whose it is. */
  private async prepare(): Promise<
    { ok: true; reader: TimelinesReader } | { ok: false; cause: string }
  > {
    const { paths, gate } = this.deps;
    try {
      const reader = await this.deps.reader();
      if (!reader) {
        return { ok: false, cause: "Missing required credentials" };
      }
      if (!readAccount(paths)) {
        await verifyAccount({ gate, reader, paths });
      }
      return { ok: true, reader };
    } catch (error) {
      const cause = gate.stop?.detail ?? (error instanceof Error ? error.message : String(error));
      return { ok: false, cause };
    }
  }

  private failed(cause: string, answered: boolean): TimelineRead {
    return {
      result: ReadResult.Failed,
      startedAt: this.startedAt.toISOString(),
      at: this.deps.now().toISOString(),
      cause,
      answered,
    };
  }

  private record(page: HomePage, read: TimelineRead): void {
    appendTimelineRead(this.deps.paths, page, read);
    switch (read.result) {
      case ReadResult.Finished:
        this.pages[page] = {
          result: read.result,
          responses: read.responses.length,
          ...(read.missed ? { missed: read.missed } : {}),
        };
        return;
      case ReadResult.Failed:
        this.pages[page] = { result: read.result, cause: read.cause };
        return;
    }
  }

  /** The newest tweet the last finished read of Following showed, where its responses still tell. */
  private newestBefore(): string | undefined {
    const { paths } = this.deps;
    const last = lastFinishedRead(readTimelineReads(paths, HomePage.Following));
    const shown = (last?.responses ?? []).flatMap((name) => {
      try {
        const page = readTimelinePage(readArchiveEntry(paths.archive, name));
        return page.ok ? page.topLevel : [];
      } catch {
        return [];
      }
    });
    return newestTweet(shown);
  }

  /** Reads `page` from its top down as far as its depth asks. */
  private async read(page: HomePage, reader: TimelinesReader): Promise<TimelineRead> {
    const { paths, gate, now } = this.deps;
    const newestBefore = page === HomePage.Following ? this.newestBefore() : undefined;
    const answeredBefore = gate.answered;
    const fail = (cause: string): TimelineRead =>
      this.failed(cause, gate.answered > answeredBefore);
    const responses: string[] = [];
    const shown: string[] = [];
    let firstAt: number | undefined;
    let cursor: string | undefined;
    for (;;) {
      const { result: error, responses: answers } = await gate.during({ label: page }, async () => {
        const asked = await reader.getHomePage(page, cursor);
        return asked.success ? undefined : asked.error;
      });
      // An answer to a stale query ID comes before the one that settles the request.
      const name = answers.findLast((answer) => answer.operation === homeOperation(page))?.name;
      if (name === undefined) {
        return fail(gate.stop?.detail ?? error ?? "no response");
      }
      const archived = readArchiveEntry(paths.archive, name);
      const answer = readTimelinePage(archived);
      if (!answer.ok) {
        return fail(answer.cause);
      }
      const at = Date.parse(archived.archivedAt);
      firstAt ??= at;
      if (at - firstAt > READ_SPAN_MINUTES * MINUTE_MS) {
        return fail(
          `the read took longer than ${READ_SPAN_MINUTES} minutes, so its pages don't join`,
        );
      }
      responses.push(name);
      shown.push(...answer.topLevel);
      if (shown.length === 0) {
        return fail("the page showed no tweets");
      }
      const missed = missedBetween(newestBefore, shown);
      const ended =
        answer.topLevel.length === 0 ||
        answer.nextCursor === undefined ||
        answer.nextCursor === cursor;
      if (ended || responses.length === PAGES_DEEP || !wantsMore(page, missed)) {
        return {
          result: ReadResult.Finished,
          startedAt: this.startedAt.toISOString(),
          at: now().toISOString(),
          responses,
          ...(missed ? { missed } : {}),
        };
      }
      cursor = answer.nextCursor;
    }
  }
}

/** Whether a read goes on below the pages it has, its depth allowing. */
function wantsMore(page: HomePage, missed: FinishedRead["missed"]): boolean {
  switch (page) {
    case HomePage.ForYou:
      return true;
    case HomePage.Following:
      return missed !== undefined;
  }
}
