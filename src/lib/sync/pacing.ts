import { CONSERVATIVE_RETRY_DELAY_MS, parseRetryAt } from "../retry-at.js";

/**
 * When an endpoint may be asked again, decided from what its last answers said. Pure: the gate
 * holds each endpoint's pace and waits as these functions tell it.
 */

const SECOND = 1000;
const MINUTE = 60 * SECOND;

/** Below this share of a window's quota, the next request waits for the window to reset. */
const LOW_REMAINING_FRACTION = 0.25;
const RESET_GRACE_MS = 5 * SECOND;
/** A 429 or an exhausted quota waits for its stated time and this much more. */
const PAUSE_GRACE_MS = MINUTE;
const ERRORS_BEFORE_BACKOFF = 5;
const ERROR_BACKOFF_MS = 15 * MINUTE;
const BACKOFFS_BEFORE_STOP = 3;
const DETAIL_JITTER_MS = 1.5 * SECOND;
const DEFAULT_INTERVAL_MS = 10 * SECOND;

/**
 * The least time between two requests to an operation. Conversations run at about half the
 * advertised TweetDetail limit; a Likes walk below the head runs at half the head's pace.
 */
function minIntervalMs(operation: string, deepWalk: boolean): number {
  switch (operation) {
    case "TweetDetail":
      return 6 * SECOND;
    case "Bookmarks":
      return 10 * SECOND;
    case "Likes":
      return deepWalk ? 30 * SECOND : 15 * SECOND;
    default:
      return DEFAULT_INTERVAL_MS;
  }
}

export type Pace = {
  /** When the last request was sent. */
  lastAt: number | undefined;
  /** Nothing is sent before this, whatever the spacing allows. */
  notBefore: number;
  errorStreak: number;
  backoffs: number;
};

export function newPace(): Pace {
  return { lastAt: undefined, notBefore: 0, errorStreak: 0, backoffs: 0 };
}

/** Whether an endpoint backed off so often that the run asks nothing more of it. */
export function isStopped(pace: Pace): boolean {
  return pace.backoffs >= BACKOFFS_BEFORE_STOP;
}

/** The earliest time the next request to the endpoint may be sent. `jitter` is in [0, 1). */
export function nextEligibleAt(
  pace: Pace,
  operation: string,
  options: { deepWalk: boolean; jitter: number },
): number {
  const jitterMs = operation === "TweetDetail" ? options.jitter * DETAIL_JITTER_MS : 0;
  const spaced =
    pace.lastAt === undefined
      ? 0
      : pace.lastAt + minIntervalMs(operation, options.deepWalk) + jitterMs;
  return Math.max(spaced, pace.notBefore);
}

function afterError(pace: Pace, now: number): Pace {
  const errorStreak = pace.errorStreak + 1;
  if (errorStreak < ERRORS_BEFORE_BACKOFF) {
    return { ...pace, errorStreak };
  }
  return {
    ...pace,
    errorStreak: 0,
    backoffs: pace.backoffs + 1,
    notBefore: Math.max(pace.notBefore, now + ERROR_BACKOFF_MS),
  };
}

/** The pace after a request that got no response. */
export function afterNoResponse(pace: Pace, sentAt: number, now: number): Pace {
  return afterError({ ...pace, lastAt: sentAt }, now);
}

/**
 * The pace after a response. A 429 or a window with nothing left pauses until the stated time
 * plus a minute, or a conservative wait when the time is unusable, and is never retried at once.
 * A window under a quarter of its quota waits for its reset. Any other error status counts
 * toward a back-off; a success clears the count.
 */
export function afterResponse(
  pace: Pace,
  response: { status: number; headers: Record<string, string> },
  sentAt: number,
  now: number,
): Pace {
  const sent = { ...pace, lastAt: sentAt };
  const limit = Number(response.headers["x-rate-limit-limit"]);
  const remaining = Number(response.headers["x-rate-limit-remaining"]);
  const hasQuota = Number.isFinite(limit) && Number.isFinite(remaining) && limit > 0;
  if (response.status === 429 || remaining <= 0) {
    const retryAt = parseRetryAt(response.headers, now)?.getTime();
    const until = (retryAt ?? now + CONSERVATIVE_RETRY_DELAY_MS) + PAUSE_GRACE_MS;
    return { ...sent, notBefore: Math.max(sent.notBefore, until) };
  }
  const next = response.status >= 400 ? afterError(sent, now) : { ...sent, errorStreak: 0 };
  if (hasQuota && remaining < limit * LOW_REMAINING_FRACTION) {
    const reset = Number(response.headers["x-rate-limit-reset"]) * SECOND;
    const until = Number.isFinite(reset) && reset > now ? reset : now + CONSERVATIVE_RETRY_DELAY_MS;
    return { ...next, notBefore: Math.max(next.notBefore, until + RESET_GRACE_MS) };
  }
  return next;
}
