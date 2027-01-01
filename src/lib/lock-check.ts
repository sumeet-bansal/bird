import {
  clearLock,
  type Halt,
  HaltReason,
  markLockChecked,
  nextHaltCheck,
  readHalt,
} from "./halt.js";
import { homeOperation, HomePage } from "./home-page.js";
import { archiveOrWarn, haltOnEvidence, recordOrRefuse, type RequestGate } from "./request-gate.js";
import { operationOf } from "./response-archive.js";
import { storePaths } from "./store/location.js";
import { WriterLock } from "./sync/lock.js";
import { readTimelinePage } from "./sync/timeline-page.js";

/**
 * How a lock ends by itself: a command about to use the session while a lock halts the account
 * asks for one page of For You, when the cooldown since the last check is over, and goes on with
 * its own work if the lock is gone. Commands that start together share one check.
 */

/** Asks for a home page through the gate it was made with. */
type HomeReader = { getHomePage(page: HomePage): Promise<unknown> };

export type LockCheckDeps = {
  /** The signed-in account's reader, sending through `gate`; undefined without credentials. */
  reader: (gate: RequestGate) => Promise<HomeReader | undefined>;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  /** Whether a limit of the caller's holds the check back. */
  heldBack?: () => boolean;
};

const ANSWER_TIMEOUT_MS = 30 * 1000;
/** How long a command waits for another's check: as long as its answer may take, and a margin. */
const WAIT_MS = ANSWER_TIMEOUT_MS + 5 * 1000;
const POLL_MS = 250;

/** What a request fails with when no connection was made. Any other failure may follow a send. */
const NOT_CONNECTED = new Set([
  "EADDRNOTAVAIL",
  "EAI_AGAIN",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETUNREACH",
  "ENOTFOUND",
]);

function neverLeft(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    NOT_CONNECTED.has(error.code)
  );
}

/**
 * The gate of one check of the lock `halt`: it sends the first page of For You it is asked for and
 * refuses everything else, retries included. For You can answer with tweets and a lock error at
 * once, so only a page of tweets with no error at all clears the halt.
 */
class LockCheckGate implements RequestGate {
  private spent = false;

  constructor(
    private readonly root: string,
    private readonly halt: Halt,
    private readonly now: () => Date,
  ) {}

  async request(...[url, init, send]: Parameters<RequestGate["request"]>): Promise<Response> {
    if (this.spent || operationOf(url) !== homeOperation(HomePage.ForYou)) {
      throw new Error("a lock check sends one page of For You");
    }
    this.spent = true;
    const sentAt = this.now();
    const checked = { ...this.halt, checkedAt: sentAt.toISOString() };
    // Marked before it is sent, so a check that dies with its process still starts the cooldown.
    if (!markLockChecked(this.root, this.halt, checked.checkedAt)) {
      throw new Error("the halt changed before the lock check was sent");
    }
    let recorded = false;
    const { response, body } = await (async () => {
      try {
        recordOrRefuse(this.root, operationOf(url), sentAt);
        recorded = true;
        const answer = await send(url, {
          ...init,
          redirect: "manual",
          signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
        });
        return { response: answer, body: await answer.clone().text() };
      } catch (error) {
        if (!recorded || neverLeft(error)) {
          // Twitter can't have seen it, so the next command may try at once.
          markLockChecked(this.root, checked, this.halt.checkedAt);
        }
        console.error(`bird: the lock check failed: ${String(error)}`);
        throw error;
      }
    })();
    const at = this.now();
    const halted = haltOnEvidence(this.root, url, response, body, at);
    archiveOrWarn(this.root, url, init, response, body, at);
    const page = readTimelinePage({ status: response.status, body });
    if (!halted && page.ok && page.topLevel.length > 0 && clearLock(this.root, checked)) {
      console.error("bird: the lock is over, and the halt is cleared.");
    }
    return response;
  }

  async admitQueryIdScrape(): Promise<void> {
    throw new Error("a lock check sends one page of For You");
  }
}

/**
 * The halt that holds a command back, if any, once a lock that is due a check has had it. A check
 * that can't be made, or that fails on the way, leaves the halt as it was.
 */
export async function haltAfterCheck(root: string, deps: LockCheckDeps): Promise<Halt | undefined> {
  const waitUntil = deps.now().getTime() + WAIT_MS;
  for (;;) {
    const halt = readHalt(root);
    if (halt?.reason !== HaltReason.Locked) {
      return halt;
    }
    let turn: WriterLock | undefined;
    try {
      turn = WriterLock.acquire(storePaths(root).haltCheckLock);
    } catch {
      // Read again: another command's check may have just ended as this one asked for a turn.
      return readHalt(root);
    }
    if (turn) {
      try {
        await checkIfDue(root, deps);
      } catch (error) {
        console.error(`bird: the lock check failed: ${String(error)}`);
      } finally {
        turn.release();
      }
      return readHalt(root);
    }
    if (deps.now().getTime() >= waitUntil) {
      return halt;
    }
    await deps.sleep(POLL_MS);
  }
}

async function checkIfDue(root: string, deps: LockCheckDeps): Promise<void> {
  // Read again in this command's turn: the one before it may have just checked.
  const halt = readHalt(root);
  const due = halt && nextHaltCheck(halt);
  if (!due || due.getTime() > deps.now().getTime()) {
    return;
  }
  const reader = await deps.reader(new LockCheckGate(root, halt, deps.now));
  // Asked last, since reading the credentials can take a while.
  if (!deps.heldBack?.()) {
    await reader?.getHomePage(HomePage.ForYou);
  }
}
