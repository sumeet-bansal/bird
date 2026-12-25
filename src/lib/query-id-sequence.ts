import { uniq } from "es-toolkit";

/** A candidate list: the operation's current query ID first, then its known fallbacks, deduped. */
export function queryIdCandidates(primary: string, fallbacks: readonly string[]): string[] {
  return uniq([primary, ...fallbacks]);
}

/** What a caller's handler makes of one candidate's non-404 response. */
enum QueryIdCandidateVerdict {
  /** The response settles the attempt: the sequence returns the handler's result. */
  Finish = "finish",
  /** The response is unusable: record its error and try the next candidate. */
  NextCandidate = "next-candidate",
}

export type QueryIdCandidateOutcome<T> =
  | { verdict: QueryIdCandidateVerdict.Finish; result: T }
  | { verdict: QueryIdCandidateVerdict.NextCandidate; error: string };

export function finishCandidate<T>(result: T): QueryIdCandidateOutcome<T> {
  return { verdict: QueryIdCandidateVerdict.Finish, result };
}

export function nextCandidate<T>(error: string): QueryIdCandidateOutcome<T> {
  return { verdict: QueryIdCandidateVerdict.NextCandidate, error };
}

/** How a query-ID candidate sequence ended. */
export enum QueryIdSequenceOutcome {
  /** A handler finished the sequence with its result. */
  Finished = "finished",
  /** Every candidate answered 404, threw, or was passed over by the handler. */
  Exhausted = "exhausted",
}

export type QueryIdSequenceResult<T> =
  | { outcome: QueryIdSequenceOutcome.Finished; result: T }
  | { outcome: QueryIdSequenceOutcome.Exhausted; lastError: string | undefined; had404: boolean };

export interface QueryIdCandidateContext {
  queryId: string;
  /** Whether an earlier candidate in this sequence answered 404. */
  had404: boolean;
}

export interface QueryIdCandidateSequence<T> {
  queryIds: readonly string[];
  /** Sends the request for one candidate. */
  send: (queryId: string) => Promise<Response>;
  /** Decides what a non-404 response means; a throw records its message and moves on. */
  handle: (
    response: Response,
    context: QueryIdCandidateContext,
  ) => Promise<QueryIdCandidateOutcome<T>>;
  onNotFound?: (queryId: string) => void;
  onError?: (queryId: string, error: string) => void;
}

/**
 * Try each query-ID candidate in order. A 404 marks `had404` and moves on; a
 * thrown error (from the request or the handler) records its message and moves
 * on; any other response goes to the handler, which finishes the sequence or
 * passes to the next candidate with an error.
 */
export async function tryQueryIdCandidates<T>(
  sequence: QueryIdCandidateSequence<T>,
): Promise<QueryIdSequenceResult<T>> {
  let had404 = false;
  let lastError: string | undefined;
  for (const queryId of sequence.queryIds) {
    try {
      const response = await sequence.send(queryId);
      if (response.status === 404) {
        had404 = true;
        lastError = "HTTP 404";
        sequence.onNotFound?.(queryId);
        continue;
      }
      const outcome = await sequence.handle(response, { queryId, had404 });
      switch (outcome.verdict) {
        case QueryIdCandidateVerdict.Finish:
          return { outcome: QueryIdSequenceOutcome.Finished, result: outcome.result };
        case QueryIdCandidateVerdict.NextCandidate:
          lastError = outcome.error;
          break;
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      sequence.onError?.(queryId, lastError);
    }
  }
  return { outcome: QueryIdSequenceOutcome.Exhausted, lastError, had404 };
}

/** One pass over a candidate list, as `withRefreshedQueryIdsOn404` consumes it. */
export type QueryIdAttemptResult<T extends object> =
  | ({ success: true; had404: boolean } & T)
  | { success: false; error: string; had404: boolean };

/** The refresh trigger for a candidate-list attempt: it failed after some candidate answered 404. */
export function failedWith404(attempt: { success: boolean; had404?: boolean }): boolean {
  return !attempt.success && attempt.had404 === true;
}

/** An exhausted sequence fails with its last error, or `unknownError` when none was recorded. */
export function settleQueryIdAttempt<T extends object>(
  sequence: QueryIdSequenceResult<QueryIdAttemptResult<T>>,
  unknownError: string,
): QueryIdAttemptResult<T> {
  switch (sequence.outcome) {
    case QueryIdSequenceOutcome.Finished:
      return sequence.result;
    case QueryIdSequenceOutcome.Exhausted:
      return { success: false, error: sequence.lastError ?? unknownError, had404: sequence.had404 };
  }
}
