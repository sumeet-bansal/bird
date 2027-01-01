import { validate } from "./decode.js";
import { AUTH_ERROR_CODES, numericCodes } from "./error-codes.js";
import {
  type GraphqlError,
  GraphqlErrorsEnvelopeSchema,
  type GraphqlTweetResult,
} from "./graphql-schemas.js";
import { CaptureOutcome, type PageResult } from "./twitter-client-page-request.js";

/**
 * Why a single-tweet read failed, for machine consumers. Only an explicit verdict from Twitter
 * becomes `NotFound`: consumers treat it as deleted and stop retrying, so anything ambiguous
 * falls into a retryable kind.
 */
export enum ReadFailureKind {
  /** Twitter says the tweet doesn't exist (deleted, or never existed). Don't retry. */
  NotFound = "not_found",
  /** It exists but this account can't see it (suspended, protected, withheld). Don't retry. */
  Unavailable = "unavailable",
  /** HTTP 429 or error code 88. Retry later. */
  RateLimited = "rate_limited",
  /** 5xx, timeout, network error, stale query ID, a non-auth 403, other GraphQL errors. Retry. */
  Transient = "transient",
  /** The response had an unexpected shape. Retry. */
  Parse = "parse",
  /** Missing, expired or rejected credentials; every later request fails too. */
  Auth = "auth",
}

/** The reasons bird assigns itself; `Unavailable` failures may also carry Twitter's own label. */
export enum ReadFailureReason {
  Deleted = "Deleted",
  Missing = "Missing",
  Suspended = "Suspended",
  Protected = "Protected",
  Withheld = "Withheld",
  Tombstone = "Tombstone",
  Unavailable = "Unavailable",
  QueryIdNotFound = "QueryIdNotFound",
  Network = "Network",
}

/** Whether a failure is X's answer about the tweet itself, which asking again won't change. */
export function isVerdictOnTweet(kind: ReadFailureKind): boolean {
  switch (kind) {
    case ReadFailureKind.NotFound:
    case ReadFailureKind.Unavailable:
      return true;
    case ReadFailureKind.RateLimited:
    case ReadFailureKind.Transient:
    case ReadFailureKind.Parse:
    case ReadFailureKind.Auth:
      return false;
  }
}

export type TweetReadFailure = {
  kind: ReadFailureKind;
  reason?: string;
  /** The HTTP status of the response the verdict came from, when there was one. */
  status?: number;
  message: string;
};

const RATE_LIMIT_ERROR_CODE = 88;

// Tombstones carry no machine-readable reason; Twitter's display text is the only signal.
const LEARN_MORE_SUFFIX = /\s*Learn more\s*$/;
const SUSPENDED_TOMBSTONE = /suspended/i;
const PROTECTED_TOMBSTONE = /limits who can view|protected/i;
const WITHHELD_TOMBSTONE = /withheld/i;
const DELETED_TOMBSTONE = /\bPost (?:was|has been) deleted\b/i;

function codesInBody(body: string): number[] {
  try {
    const parsed = validate(GraphqlErrorsEnvelopeSchema, JSON.parse(body));
    return parsed.success ? numericCodes(parsed.data.errors ?? []) : [];
  } catch {
    return [];
  }
}

/** The kind a rate-limit or auth code decides, whatever else the response says. */
function decisiveKind(codes: number[]): ReadFailureKind | undefined {
  const kind = kindFromCodes(codes, ReadFailureKind.Transient);
  return kind === ReadFailureKind.Transient ? undefined : kind;
}

/** Kind from GraphQL error codes alone; `fallback` when no code decides it. */
function kindFromCodes(codes: number[], fallback: ReadFailureKind): ReadFailureKind {
  if (codes.includes(RATE_LIMIT_ERROR_CODE)) {
    return ReadFailureKind.RateLimited;
  }
  if (codes.some((code) => AUTH_ERROR_CODES.has(code))) {
    return ReadFailureKind.Auth;
  }
  return fallback;
}

/** A non-2xx response. A 404 here is the endpoint (a stale query ID), never the tweet. */
export function classifyHttpFailure(status: number, body: string): TweetReadFailure {
  const trimmed = body.trim();
  const message = trimmed ? `HTTP ${status}: ${trimmed.slice(0, 200)}` : `HTTP ${status}`;
  const codes = codesInBody(body);
  if (status === 429) {
    return { kind: ReadFailureKind.RateLimited, status, message };
  }
  if (status === 401) {
    return { kind: ReadFailureKind.Auth, status, message };
  }
  if (status === 403) {
    // A 403 with no code is almost always a rejected session; a non-auth code may be per-tweet.
    const kind =
      codes.length === 0 ? ReadFailureKind.Auth : kindFromCodes(codes, ReadFailureKind.Transient);
    return { kind, status, message };
  }
  if (status === 404) {
    return {
      kind: ReadFailureKind.Transient,
      reason: ReadFailureReason.QueryIdNotFound,
      status,
      message,
    };
  }
  return { kind: kindFromCodes(codes, ReadFailureKind.Transient), status, message };
}

/** A 200 whose GraphQL `errors` left no usable data. */
export function classifyGraphqlErrors(errors: GraphqlError[], status?: number): TweetReadFailure {
  const message = errors.flatMap((error) => (error.message ? [error.message] : [])).join(", ");
  return {
    kind: kindFromCodes(numericCodes(errors), ReadFailureKind.Transient),
    ...(status === undefined ? {} : { status }),
    message: message || "GraphQL error",
  };
}

/** A capture page that didn't come back `ok`. */
export function classifyPageFailure(page: PageResult): TweetReadFailure {
  const status = page.response?.status;
  const message = page.error ?? "Unknown error fetching tweet detail";
  const withStatus = status === undefined ? {} : { status };
  switch (page.outcome) {
    case CaptureOutcome.Paused:
      return { kind: ReadFailureKind.RateLimited, ...withStatus, message };
    case CaptureOutcome.Ok:
    case CaptureOutcome.Error:
      break;
  }
  if (page.errorKind === "rate_limited") {
    return { kind: ReadFailureKind.RateLimited, ...withStatus, message };
  }
  if (page.errorKind === "parse_error") {
    return { kind: ReadFailureKind.Parse, ...withStatus, message };
  }
  if (page.errorKind === "network_error") {
    return { kind: ReadFailureKind.Transient, reason: ReadFailureReason.Network, message };
  }
  // A non-2xx response decides by its status, with the body's error codes where the status
  // leaves it open (see `classifyHttpFailure`).
  if (page.response && page.response.status >= 300) {
    return classifyHttpFailure(page.response.status, page.response.body);
  }
  if (page.errorKind === "graphql_error") {
    const parsed = validate(GraphqlErrorsEnvelopeSchema, page.envelope);
    const errors = parsed.success ? (parsed.data.errors ?? []) : [];
    return errors.length > 0
      ? classifyGraphqlErrors(errors, status)
      : { kind: ReadFailureKind.Transient, ...withStatus, message };
  }
  return { kind: ReadFailureKind.Transient, ...withStatus, message };
}

function classifyTombstone(text: string): Omit<TweetReadFailure, "status"> {
  const message = text.replace(LEARN_MORE_SUFFIX, "").trim();
  if (!message) {
    return { kind: ReadFailureKind.Parse, message: "Tombstone without text" };
  }
  if (SUSPENDED_TOMBSTONE.test(text)) {
    return { kind: ReadFailureKind.Unavailable, reason: ReadFailureReason.Suspended, message };
  }
  if (PROTECTED_TOMBSTONE.test(text)) {
    return { kind: ReadFailureKind.Unavailable, reason: ReadFailureReason.Protected, message };
  }
  if (WITHHELD_TOMBSTONE.test(text)) {
    return { kind: ReadFailureKind.Unavailable, reason: ReadFailureReason.Withheld, message };
  }
  if (DELETED_TOMBSTONE.test(text)) {
    return { kind: ReadFailureKind.NotFound, reason: ReadFailureReason.Deleted, message };
  }
  return { kind: ReadFailureKind.Unavailable, reason: ReadFailureReason.Tombstone, message };
}

/** What a 200 TweetDetail response said about a focal tweet it yielded no mappable copy of. */
export type MissingTweetEvidence = {
  /** The focal result, if any. */
  result: GraphqlTweetResult | undefined;
  /** The focal slot held an explicit, empty `tweet_results` (see `findFocalTweet`). */
  emptySlot: boolean;
  /** The tweet's id appears elsewhere in the response, which makes an empty slot ambiguous. */
  mentionedElsewhere: boolean;
  /**
   * GraphQL errors beside the data. A rate-limit or auth code decides first; other errors decide
   * only when no tombstone or unavailable result answers, since Twitter often attaches unrelated
   * partial errors.
   */
  errors: GraphqlError[];
  status: number;
};

/** Why a 200 TweetDetail response yielded no mappable tweet. */
export function classifyMissingTweet(evidence: MissingTweetEvidence): TweetReadFailure {
  const { result, status } = evidence;
  const decisive = decisiveKind(numericCodes(evidence.errors));
  if (decisive) {
    return { ...classifyGraphqlErrors(evidence.errors, status), kind: decisive };
  }
  if (result?.__typename === "TweetTombstone") {
    return { ...classifyTombstone(result.tombstone?.text?.text ?? ""), status };
  }
  if (result?.__typename === "TweetUnavailable") {
    return {
      kind: ReadFailureKind.Unavailable,
      reason: result.reason ?? ReadFailureReason.Unavailable,
      status,
      message: "Tweet is unavailable",
    };
  }
  if (evidence.errors.length > 0) {
    return classifyGraphqlErrors(evidence.errors, status);
  }
  if (!result && evidence.emptySlot && !evidence.mentionedElsewhere) {
    return {
      kind: ReadFailureKind.NotFound,
      reason: ReadFailureReason.Missing,
      status,
      message: "Tweet not found in response",
    };
  }
  return {
    kind: ReadFailureKind.Parse,
    status,
    message: result ? "Tweet in response could not be parsed" : "Tweet not found in response",
  };
}

/** True when any object anywhere in the response carries this `rest_id` (modules included). */
export function responseMentionsTweet(data: unknown, tweetId: string): boolean {
  if (Array.isArray(data)) {
    return data.some((item) => responseMentionsTweet(item, tweetId));
  }
  if (data && typeof data === "object") {
    return Object.entries(data).some(
      ([key, value]) =>
        (key === "rest_id" && value === tweetId) || responseMentionsTweet(value, tweetId),
    );
  }
  return false;
}
