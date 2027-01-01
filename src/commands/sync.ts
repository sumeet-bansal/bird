import { once } from "node:events";
import type { Command } from "commander";
import { timelineIntervals } from "../cli/config.js";
import type { CliContext } from "../cli/shared.js";
import { extractTweetId } from "../lib/extract-tweet-id.js";
import { GrokCom, type GrokReader } from "../lib/grok-com.js";
import { describeHalt, type Halt } from "../lib/halt.js";
import { haltAfterCheck } from "../lib/lock-check.js";
import { StatusKind } from "../lib/output.js";
import type { RequestGate } from "../lib/request-gate.js";
import { sleep } from "../lib/sleep.js";
import type { IndexBuildResult } from "../lib/store/index-build.js";
import { storeDir, type StorePaths, storePaths } from "../lib/store/location.js";
import { accountRequests } from "../lib/sync/account-requests.js";
import { type EmbedClient, HttpEmbedClient } from "../lib/sync/embed.js";
import { EmbedRoute } from "../lib/sync/embed-route.js";
import {
  GROK_TWITTER_DAILY_REQUESTS,
  type GrokReport,
  GrokRun,
  nextGrokRun,
} from "../lib/sync/grok-run.js";
import { LockedIndex, type StoreIndex, withIndexCopy } from "../lib/sync/index-port.js";
import { WriterLock } from "../lib/sync/lock.js";
import { exitCodeOf, SyncOutcome } from "../lib/sync/outcome.js";
import { type DryRunPlan, planDryRun, readStatus, type SyncStatus } from "../lib/sync/report.js";
import {
  DEFAULT_SYNC_SETTINGS,
  type RunReport,
  type SyncReader,
  SyncRun,
  type SyncSettings,
  TIMELINES_DAILY_REQUESTS,
} from "../lib/sync/run.js";
import { SyncStateStore } from "../lib/sync/state.js";
import { GROK_RULES, SYNC_RULES, SyncGate, TIMELINES_RULES } from "../lib/sync/sync-gate.js";
import {
  type TimelinesReader,
  type TimelinesReport,
  TimelinesRun,
} from "../lib/sync/timelines-run.js";
import { TwitterClient } from "../lib/twitter-client.js";
import type { TwitterClientGrokMethods } from "../lib/twitter-client-grok.js";

/** The forms of `bird sync`. */
export enum SyncForm {
  /** Everything due, inside the cap. */
  Run = "run",
  /** One tweet's context, now. */
  Tweet = "tweet",
  Status = "status",
  DryRun = "dry-run",
  Rebuild = "rebuild",
  Resume = "resume",
  /** One read of each home page. */
  Timelines = "timelines",
  /** The account's chats with Grok. */
  Grok = "grok",
}

/** The words that ask for a job of its own, where a tweet would stand. */
const JOB_WORDS = new Map<string, SyncForm>([
  ["timelines", SyncForm.Timelines],
  ["grok", SyncForm.Grok],
]);

/**
 * How long `sync timelines` and `sync grok` wait for one answer where no timeout is set. A run
 * holds the job's lock, so one that waited on a dead connection would keep every later run from
 * starting.
 */
const JOB_TIMEOUT_MS = 30 * 1000;

type SyncFlags = { status?: boolean; dryRun?: boolean; rebuild?: boolean; resume?: boolean };

const TWEET_ID = /^\d{1,20}$/;

/** Which form an invocation is. The flags exclude each other and an argument. */
export function parseSyncForm(
  argument: string | undefined,
  flags: SyncFlags,
): { ok: true; form: SyncForm; tweetId?: string } | { ok: false; error: string } {
  const chosen = [
    flags.status ? SyncForm.Status : undefined,
    flags.dryRun ? SyncForm.DryRun : undefined,
    flags.rebuild ? SyncForm.Rebuild : undefined,
    flags.resume ? SyncForm.Resume : undefined,
  ].flatMap((form) => form ?? []);
  const [form] = chosen;
  if (chosen.length > 1 || (form !== undefined && argument !== undefined)) {
    return {
      ok: false,
      error:
        "Give one of --status, --dry-run, --rebuild, --resume, timelines, grok or a tweet, not several.",
    };
  }
  if (form !== undefined) {
    return { ok: true, form };
  }
  if (argument === undefined) {
    return { ok: true, form: SyncForm.Run };
  }
  const job = JOB_WORDS.get(argument);
  if (job !== undefined) {
    return { ok: true, form: job };
  }
  const tweetId = extractTweetId(argument);
  return TWEET_ID.test(tweetId)
    ? { ok: true, form: SyncForm.Tweet, tweetId }
    : { ok: false, error: "Expected a tweet URL or id, `timelines` or `grok`." };
}

/** What the command reaches the outside world through; tests substitute each. */
export type SyncEnvironment = {
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
  stopRequested: () => boolean;
  embedClient: EmbedClient;
  /** The store's index, for a form that holds the writer lock. */
  index: (storeDir: string, holdsStore: () => boolean) => StoreIndex;
  /** The same index read through a private copy, for a form that doesn't. */
  withIndexCopy: typeof withIndexCopy;
  /** The reader for the signed-in account, sending through `gate`; undefined without credentials. */
  reader: (
    gate: RequestGate,
  ) => Promise<(SyncReader & TimelinesReader & TwitterClientGrokMethods) | undefined>;
  /** grok.com, read with the temporary key X gave. */
  grok: (key: string) => GrokReader;
};

/** The one JSON line a form other than `--status` prints. */
export type SyncReport = { outcome: SyncOutcome; detail?: string } & Partial<
  Pick<RunReport, "added" | "removed" | "requests" | "walks" | "problemResponses">
> &
  Partial<Pick<IndexBuildResult, "responsesRead" | "bareUsers" | "tweets" | "users" | "saves">> &
  Partial<DryRunPlan> &
  Partial<Pick<TimelinesReport, "pages" | "sent">> &
  Partial<Pick<GrokReport, "grok">>;

/** What an invocation prints, and its exit code: the store's status, or a report with an outcome. */
export type SyncResult =
  | { exitCode: number; report: SyncReport }
  | { exitCode: 0; status: SyncStatus };

function outcome(report: SyncReport): SyncResult {
  return { exitCode: exitCodeOf(report.outcome), report };
}

/**
 * The halt that keeps a job from starting, once a lock due a check has had it. At the account's
 * limit, or told to stop, a job sends nothing, this check included.
 */
function haltOnJob(
  paths: StorePaths,
  settings: SyncSettings,
  env: SyncEnvironment,
): Promise<Halt | undefined> {
  return haltAfterCheck(paths.root, {
    reader: env.reader,
    now: env.now,
    sleep: env.sleep,
    heldBack: () =>
      env.stopRequested() ||
      accountRequests(paths, [], env.now()).total >= settings.accountDailyRequests,
  });
}

/** The forms that write the store: one at a time, under the writer lock. */
async function writeStore(
  form: SyncForm.Run | SyncForm.Tweet | SyncForm.Rebuild | SyncForm.Resume,
  tweetId: string | undefined,
  paths: StorePaths,
  settings: SyncSettings,
  env: SyncEnvironment,
): Promise<SyncReport> {
  const lock = WriterLock.acquire(paths.lock);
  if (!lock) {
    return { outcome: SyncOutcome.Busy, detail: "another sync run holds the store" };
  }
  const index = env.index(paths.root, () => lock.isHeld());
  try {
    if (form === SyncForm.Rebuild) {
      const { responsesRead, problemResponses, bareUsers, tweets, users, saves } = index.rebuild();
      const counts = { responsesRead, problemResponses, bareUsers, tweets, users, saves };
      return { outcome: SyncOutcome.Complete, detail: "the index is rebuilt", ...counts };
    }
    const state = new SyncStateStore(paths.state, () => lock.isHeld());
    const halt = form === SyncForm.Resume ? undefined : await haltOnJob(paths, settings, env);
    if (halt) {
      const halted = { outcome: SyncOutcome.Halted, detail: describeHalt(halt) };
      state.setLastRun({ ...halted, at: env.now().toISOString() });
      return halted;
    }
    const gate = new SyncGate({
      root: paths.root,
      rules: SYNC_RULES,
      state,
      lock,
      cap: settings.dailyRequests,
      accountCap: settings.accountDailyRequests,
      now: env.now,
      sleep: env.sleep,
      random: env.random,
      stopRequested: env.stopRequested,
      accountCheckWhileHalted: form === SyncForm.Resume,
    });
    const reader = await env.reader(gate);
    if (!reader) {
      const failed = { outcome: SyncOutcome.Error, detail: "missing credentials" };
      state.setLastRun({ ...failed, at: env.now().toISOString() });
      return failed;
    }
    const run = new SyncRun({
      paths,
      settings,
      reader,
      gate,
      state,
      index,
      embed: new EmbedRoute({
        client: env.embedClient,
        state,
        archive: paths.archive,
        now: env.now,
        sleep: env.sleep,
        random: env.random,
      }),
      now: env.now,
      stopRequested: env.stopRequested,
      holdsStore: () => lock.isHeld(),
    });
    return form === SyncForm.Resume ? await run.resume() : await run.execute(tweetId);
  } finally {
    index.close();
    lock.release();
  }
}

/**
 * `bird sync timelines`. It has its own lock, state and cap, so it runs beside `bird sync`, which
 * can take hours, and neither spends the other's requests.
 */
async function syncTimelines(
  paths: StorePaths,
  settings: SyncSettings,
  env: SyncEnvironment,
): Promise<SyncReport> {
  if (settings.timelines === undefined) {
    const detail = "this machine isn't set to sync timelines: set `sync.timelines` in the config";
    return { outcome: SyncOutcome.Error, detail };
  }
  const lock = WriterLock.acquire(paths.timelinesLock);
  if (!lock) {
    return { outcome: SyncOutcome.Busy, detail: "the last timelines run is still going" };
  }
  try {
    const halt = await haltOnJob(paths, settings, env);
    if (halt) {
      return { outcome: SyncOutcome.Halted, detail: describeHalt(halt), pages: {}, sent: 0 };
    }
    const gate = new SyncGate({
      root: paths.root,
      rules: TIMELINES_RULES,
      state: new SyncStateStore(paths.timelinesState, () => lock.isHeld()),
      lock,
      cap: TIMELINES_DAILY_REQUESTS,
      accountCap: settings.accountDailyRequests,
      now: env.now,
      sleep: env.sleep,
      random: env.random,
      stopRequested: env.stopRequested,
      accountCheckWhileHalted: false,
    });
    const run = new TimelinesRun({
      paths,
      gate,
      reader: () => env.reader(gate),
      every: settings.timelines,
      now: env.now,
    });
    return await run.execute();
  } finally {
    lock.release();
  }
}

/**
 * `bird sync grok`. It has its own lock, state and caps, one for X and one for grok.com, and runs
 * beside the other jobs.
 */
async function syncGrok(
  paths: StorePaths,
  settings: SyncSettings,
  env: SyncEnvironment,
): Promise<SyncReport> {
  if (!settings.grok) {
    const detail = "this machine isn't set to sync Grok chats: set `sync.grok` in the config";
    return { outcome: SyncOutcome.Error, detail };
  }
  const lock = WriterLock.acquire(paths.grokLock);
  if (!lock) {
    return { outcome: SyncOutcome.Busy, detail: "the last run of `sync grok` is still going" };
  }
  try {
    const state = new SyncStateStore(paths.grokState, () => lock.isHeld());
    // Asked first: with a halt in force, the check below can send a request.
    const dueAt = nextGrokRun(state.current, env.now());
    if (dueAt) {
      const detail = `the last run was less than a day ago; the next is due at ${dueAt.toISOString()}`;
      return { outcome: SyncOutcome.Complete, detail };
    }
    const halt = await haltOnJob(paths, settings, env);
    if (halt) {
      return { outcome: SyncOutcome.Halted, detail: describeHalt(halt) };
    }
    const gate = new SyncGate({
      root: paths.root,
      rules: GROK_RULES,
      state,
      lock,
      cap: GROK_TWITTER_DAILY_REQUESTS,
      accountCap: settings.accountDailyRequests,
      now: env.now,
      sleep: env.sleep,
      random: env.random,
      stopRequested: env.stopRequested,
      accountCheckWhileHalted: false,
    });
    const run = new GrokRun({
      paths,
      gate,
      state,
      reader: () => env.reader(gate),
      grok: env.grok,
      embed: new EmbedRoute({
        client: env.embedClient,
        state,
        archive: paths.archive,
        now: env.now,
        sleep: env.sleep,
        random: env.random,
      }),
      withIndexCopy: env.withIndexCopy,
      now: env.now,
      sleep: env.sleep,
      random: env.random,
      stopRequested: env.stopRequested,
      holdsStore: () => lock.isHeld(),
    });
    return await run.execute();
  } finally {
    lock.release();
  }
}

/** Runs one form of `bird sync` against the store at `root` and returns what to print. */
export async function runSync(
  input: { form: SyncForm; tweetId?: string; root: string; settings: SyncSettings },
  env: SyncEnvironment,
): Promise<SyncResult> {
  const paths = storePaths(input.root);
  try {
    switch (input.form) {
      case SyncForm.Status:
        return { exitCode: 0, status: readStatus(paths, input.settings, env.now()) };
      case SyncForm.DryRun:
        return outcome({
          outcome: SyncOutcome.DryRun,
          ...env.withIndexCopy(paths.root, (facts) =>
            planDryRun(paths, input.settings, facts, env.now()),
          ),
        });
      case SyncForm.Run:
      case SyncForm.Tweet:
      case SyncForm.Rebuild:
      case SyncForm.Resume:
        return outcome(await writeStore(input.form, input.tweetId, paths, input.settings, env));
      case SyncForm.Timelines:
        return outcome(await syncTimelines(paths, input.settings, env));
      case SyncForm.Grok:
        return outcome(await syncGrok(paths, input.settings, env));
    }
  } catch (error) {
    return outcome({
      outcome: SyncOutcome.Error,
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

/** Whether a form writes the store, and so holds a lock. */
function writesStore(form: SyncForm): boolean {
  switch (form) {
    case SyncForm.Status:
    case SyncForm.DryRun:
      return false;
    case SyncForm.Run:
    case SyncForm.Tweet:
    case SyncForm.Rebuild:
    case SyncForm.Resume:
    case SyncForm.Timelines:
    case SyncForm.Grok:
      return true;
  }
}

/** How long a form waits for one answer where no timeout is set; undefined for no limit. */
function defaultTimeout(form: SyncForm): number | undefined {
  switch (form) {
    case SyncForm.Timelines:
    case SyncForm.Grok:
      return JOB_TIMEOUT_MS;
    case SyncForm.Run:
    case SyncForm.Tweet:
    case SyncForm.Status:
    case SyncForm.DryRun:
    case SyncForm.Rebuild:
    case SyncForm.Resume:
      return undefined;
  }
}

/** The stderr status for an outcome. */
function outcomeStatus(result: SyncOutcome): StatusKind {
  switch (result) {
    case SyncOutcome.Complete:
    case SyncOutcome.DryRun:
      return StatusKind.Ok;
    case SyncOutcome.Budget:
    case SyncOutcome.Busy:
      return StatusKind.Info;
    case SyncOutcome.Halted:
    case SyncOutcome.Error:
      return StatusKind.Err;
  }
}

/** Prints a result, one line of JSON or the status, and ends the process with its exit code. */
function printAndExit(ctx: CliContext, result: SyncResult): never {
  if ("status" in result) {
    console.log(JSON.stringify(result.status, null, 2));
  } else {
    const { report } = result;
    console.log(JSON.stringify(report));
    if (report.outcome !== SyncOutcome.Complete) {
      console.error(
        `${ctx.p(outcomeStatus(report.outcome))}sync ${report.outcome}${report.detail ? `: ${report.detail}` : ""}`,
      );
    }
  }
  process.exit(result.exitCode);
}

export function registerSyncCommand(program: Command, ctx: CliContext): void {
  program
    .command("sync")
    .description(
      "Collect the account's likes and bookmarks, with their context, into the local store",
    )
    .argument(
      "[tweet-id-or-url|timelines|grok]",
      "Fetch only this tweet's context, without making it a save; or `timelines`, to read the For You and Following pages once into the store; or `grok`, to store the account's chats with Grok",
    )
    .option("--status", "Print what is stored and pending, and the last 24 hours of requests")
    .option("--dry-run", "Print what a run would request, requesting nothing")
    .option("--rebuild", "Rebuild the index from the archive and the ledger")
    .option(
      "--resume",
      "Clear a halt after one passing account check. For a person to run after checking the session in the browser; an agent must never run it.",
    )
    .addHelpText(
      "after",
      () =>
        `\n${ctx.colors.section("Outcome")}\n${ctx.colors.muted(
          "  A run prints one JSON line whose `outcome` sets the exit code:\n  complete 0, error 1, budget 3, busy 4, halted 5, dry_run 6.",
        )}\n\n${ctx.colors.section("Halt")}\n${ctx.colors.muted(
          "  A locked account or a rejected session halts every logged-in bird command.\n  After a lock, a command checks by itself whether the lock is over, once in five minutes at\n  most, and goes on when it is. A rejected session only a person clears, with --resume. An\n  agent must never run --resume.",
        )}`,
    )
    .action(async (argument: string | undefined, flags: SyncFlags) => {
      const parsed = parseSyncForm(argument, flags);
      if (!parsed.ok) {
        return printAndExit(ctx, outcome({ outcome: SyncOutcome.Error, detail: parsed.error }));
      }
      const root = ctx.configError === undefined ? storeDir() : null;
      if (!root) {
        const detail = ctx.configError ?? "This process has no store.";
        return printAndExit(ctx, outcome({ outcome: SyncOutcome.Error, detail }));
      }
      if (ctx.archiveDir !== undefined && writesStore(parsed.form)) {
        // The ledger and the index name responses by their place in the store's own archive.
        const detail = "BIRD_ARCHIVE_DIR is set, and sync keeps its responses in the store.";
        return printAndExit(ctx, outcome({ outcome: SyncOutcome.Error, detail }));
      }
      let stopping = false;
      const stop = (): void => {
        stopping = true;
      };
      // The installed types give `process.on` no signal overload; `once` from node:events has one.
      void once(process, "SIGINT").then(stop);
      void once(process, "SIGTERM").then(stop);

      const opts = program.opts();
      const result = await runSync(
        {
          form: parsed.form,
          ...(parsed.tweetId === undefined ? {} : { tweetId: parsed.tweetId }),
          root,
          settings: {
            ...DEFAULT_SYNC_SETTINGS,
            ...ctx.config.sync,
            timelines: timelineIntervals(ctx.config),
          },
        },
        {
          now: () => new Date(),
          sleep,
          random: Math.random,
          stopRequested: () => stopping,
          embedClient: new HttpEmbedClient(),
          index: (dir, holdsStore) => new LockedIndex(dir, () => new Date(), holdsStore),
          withIndexCopy,
          reader: async (gate) => {
            const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);
            for (const warning of warnings) {
              console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
            }
            if (!cookies.authToken || !cookies.ct0) {
              return undefined;
            }
            // Query IDs refresh only on a 404, through the gate, never ahead of the first request.
            return new TwitterClient({
              cookies,
              timeoutMs: ctx.resolveTimeoutFromOptions(opts) ?? defaultTimeout(parsed.form),
              autoRefreshQueryIds: false,
              gate,
            });
          },
          grok: (key) => new GrokCom(key),
        },
      );

      printAndExit(ctx, result);
    });
}
