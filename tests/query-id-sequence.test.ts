import { describe, expect, it } from "bun:test";
import {
  finishCandidate,
  nextCandidate,
  type QueryIdCandidateContext,
  type QueryIdCandidateOutcome,
  QueryIdSequenceOutcome,
  queryIdCandidates,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "../src/lib/twitter-client-base.js";

type Reply = { status: number } | { throws: string };

/** Runs a sequence whose `send` answers each candidate from `replies` and whose handler finishes on 200. */
async function runSequence(replies: Record<string, Reply>, queryIds = Object.keys(replies)) {
  const sent: string[] = [];
  const handled: QueryIdCandidateContext[] = [];
  const notFound: string[] = [];
  const errors: Array<[string, string]> = [];
  const result = await tryQueryIdCandidates<string>({
    queryIds,
    send: async (queryId) => {
      sent.push(queryId);
      const reply = replies[queryId];
      if (!reply) {
        throw new Error(`no reply for ${queryId}`);
      }
      if ("throws" in reply) {
        throw new Error(reply.throws);
      }
      return new Response(null, { status: reply.status });
    },
    handle: async (response, context): Promise<QueryIdCandidateOutcome<string>> => {
      handled.push(context);
      if (response.status === 200) {
        return finishCandidate(`finished at ${context.queryId}`);
      }
      if (response.status === 418) {
        throw new Error("handler threw");
      }
      return nextCandidate(`HTTP ${response.status}`);
    },
    onNotFound: (queryId) => notFound.push(queryId),
    onError: (queryId, error) => errors.push([queryId, error]),
  });
  return { result, sent, handled, notFound, errors };
}

describe("queryIdCandidates", () => {
  it("puts the primary first and drops repeated fallbacks, keeping their order", () => {
    expect(queryIdCandidates("a", ["b", "a", "c", "b"])).toEqual(["a", "b", "c"]);
  });
});

describe("tryQueryIdCandidates", () => {
  it("moves past a 404, marks had404, and finishes on the handler's result", async () => {
    const run = await runSequence({ a: { status: 404 }, b: { status: 200 }, c: { status: 200 } });
    expect(run.result).toEqual({
      outcome: QueryIdSequenceOutcome.Finished,
      result: "finished at b",
    });
    expect(run.sent).toEqual(["a", "b"]);
    expect(run.notFound).toEqual(["a"]);
    expect(run.handled).toEqual([{ queryId: "b", had404: true }]);
  });

  it("records a thrown request error and moves on", async () => {
    const run = await runSequence({ a: { throws: "socket hang up" }, b: { status: 200 } });
    expect(run.result).toEqual({
      outcome: QueryIdSequenceOutcome.Finished,
      result: "finished at b",
    });
    expect(run.errors).toEqual([["a", "socket hang up"]]);
    expect(run.handled).toEqual([{ queryId: "b", had404: false }]);
  });

  it("records an error the handler throws and moves on", async () => {
    const run = await runSequence({ a: { status: 418 }, b: { status: 200 } });
    expect(run.result.outcome).toBe(QueryIdSequenceOutcome.Finished);
    expect(run.errors).toEqual([["a", "handler threw"]]);
  });

  it("moves on when the handler asks for the next candidate", async () => {
    const run = await runSequence({ a: { status: 500 }, b: { status: 200 } });
    expect(run.result.outcome).toBe(QueryIdSequenceOutcome.Finished);
    expect(run.sent).toEqual(["a", "b"]);
  });

  it("reports the last recorded error and had404 once every candidate is spent", async () => {
    expect((await runSequence({ a: { status: 404 }, b: { status: 500 } })).result).toEqual({
      outcome: QueryIdSequenceOutcome.Exhausted,
      lastError: "HTTP 500",
      had404: true,
    });
    expect((await runSequence({ a: { status: 500 }, b: { status: 404 } })).result).toEqual({
      outcome: QueryIdSequenceOutcome.Exhausted,
      lastError: "HTTP 404",
      had404: true,
    });
    expect((await runSequence({ a: { throws: "timeout" } })).result).toEqual({
      outcome: QueryIdSequenceOutcome.Exhausted,
      lastError: "timeout",
      had404: false,
    });
    expect((await runSequence({}, [])).result).toEqual({
      outcome: QueryIdSequenceOutcome.Exhausted,
      lastError: undefined,
      had404: false,
    });
  });
});

describe("settleQueryIdAttempt", () => {
  it("passes a finished result through and fails an exhausted sequence", () => {
    const finished = { success: true as const, had404: true, value: 1 };
    expect(
      settleQueryIdAttempt<{ value: number }>(
        { outcome: QueryIdSequenceOutcome.Finished, result: finished },
        "unknown",
      ),
    ).toBe(finished);
    expect(
      settleQueryIdAttempt<{ value: number }>(
        { outcome: QueryIdSequenceOutcome.Exhausted, lastError: "HTTP 404", had404: true },
        "unknown",
      ),
    ).toEqual({ success: false, error: "HTTP 404", had404: true });
    expect(
      settleQueryIdAttempt<{ value: number }>(
        { outcome: QueryIdSequenceOutcome.Exhausted, lastError: undefined, had404: false },
        "unknown",
      ),
    ).toEqual({ success: false, error: "unknown", had404: false });
  });
});
