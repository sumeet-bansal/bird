import { CONSERVATIVE_RETRY_DELAY_MS, parseRetryAt } from "../retry-at.js";

/**
 * When the next request may be sent: spaced from the one before it, whatever that asked, and after
 * any pause its endpoint's last answers call for. Pure: the gate holds each endpoint's pace and
 * waits as these functions tell it.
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

/** The least time between two of a job's requests, whatever they ask, and the most jitter added. */
export type Spacing = { minMs: number; jitterMs: number };

/** Logged-in requests `bird sync` sends in any hour, at most. */
const HOURLY_REQUESTS = 60;
/** Requests never closer than an hour's share can't exceed the hourly limit in any hour. */
export const SYNC_SPACING: Spacing = {
  minMs: (60 * MINUTE) / HOURLY_REQUESTS,
  jitterMs: 10 * SECOND,
};
/** `bird sync timelines` sends a handful of requests a run, a few seconds apart. */
export const TIMELINES_SPACING: Spacing = { minMs: 3 * SECOND, jitterMs: 3 * SECOND };
/** `bird sync grok`, to X and to grok.com alike. grok.com states no limits, so bird keeps its own. */
export const GROK_SPACING: Spacing = { minMs: 3 * SECOND, jitterMs: 3 * SECOND };

/** The earliest time a request may follow the one sent at `lastSentAt`. `jitter` is in [0, 1). */
export function nextSendAt(
  lastSentAt: number | undefined,
  spacing: Spacing,
  jitter: number,
): number {
  return lastSentAt === undefined ? 0 : lastSentAt + spacing.minMs + jitter * spacing.jitterMs;
}

export type Pace = {
  /** Nothing is sent to the endpoint before this, whatever the spacing allows. */
  notBefore: number;
  /** The HTTP status of the answer that last asked for a rate-limit pause. */
  pausedBy?: number;
  errorStreak: number;
  backoffs: number;
};

export function newPace(): Pace {
  return { notBefore: 0, errorStreak: 0, backoffs: 0 };
}

/** Whether an endpoint backed off so often that the run asks nothing more of it. */
export function isStopped(pace: Pace): boolean {
  return pace.backoffs >= BACKOFFS_BEFORE_STOP;
}

/** The pace after an error, or after a request that got no response. */
export function afterError(pace: Pace, now: number): Pace {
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

/**
 * The pace after a response. A 429 or a window with nothing left pauses until the stated time
 * plus a minute, or a conservative wait when the time is unusable, and is never retried at once.
 * A window under a quarter of its quota waits for its reset. Any other error status counts
 * toward a back-off; a success clears the count.
 */
export function afterResponse(
  pace: Pace,
  response: { status: number; headers: Record<string, string> },
  now: number,
): Pace {
  const limit = Number(response.headers["x-rate-limit-limit"]);
  const remaining = Number(response.headers["x-rate-limit-remaining"]);
  const hasQuota = Number.isFinite(limit) && Number.isFinite(remaining) && limit > 0;
  if (response.status === 429 || remaining <= 0) {
    const retryAt = parseRetryAt(response.headers, now)?.getTime();
    const until = (retryAt ?? now + CONSERVATIVE_RETRY_DELAY_MS) + PAUSE_GRACE_MS;
    return {
      ...pace,
      notBefore: Math.max(pace.notBefore, until),
      pausedBy: response.status,
    };
  }
  const next = response.status >= 400 ? afterError(pace, now) : { ...pace, errorStreak: 0 };
  if (hasQuota && remaining < limit * LOW_REMAINING_FRACTION) {
    const reset = Number(response.headers["x-rate-limit-reset"]) * SECOND;
    const until = Number.isFinite(reset) && reset > now ? reset : now + CONSERVATIVE_RETRY_DELAY_MS;
    return {
      ...next,
      notBefore: Math.max(next.notBefore, until + RESET_GRACE_MS),
      pausedBy: response.status,
    };
  }
  return next;
}
