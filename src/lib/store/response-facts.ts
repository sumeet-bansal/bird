import { z } from "zod";
import { validate } from "../decode.js";
import type { GraphqlError, TimelineInstruction } from "../graphql-schemas.js";
import {
  findFocalTweet,
  tweetSlotsFromInstructions,
  userResultsFromInstructions,
} from "../timeline-instructions.js";
import { BookmarksResponseSchema, LikesResponseSchema } from "../timeline-response-schemas.js";
import {
  classifyGraphqlErrors,
  classifyMissingTweet,
  ReadFailureKind,
  ReadFailureReason,
  responseMentionsTweet,
} from "../tweet-read-failure.js";
import { TweetDetailResponseSchema } from "../twitter-client-tweet-detail.js";
import { FollowListResponseSchema, RestUserListResponseSchema } from "../users-schemas.js";
import type { ArchivedRecord } from "./archive-files.js";
import { EMBED_HOST, EMBED_PATH, type EmbedOutcome, readEmbedAnswer } from "./embed-answer.js";
import {
  isEntityId,
  Route,
  type Sightings,
  TombstoneKind,
  type TombstoneSighting,
  type UserSighting,
} from "./records.js";
import { mapRestUser, mapUserResult, sightingsInTweetResult, tombstoneOf } from "./tweet-record.js";

/**
 * What one archived response shows, read with the schemas the live commands use. Pure: a record
 * in, facts out, so the same record gives the same facts whenever it is read.
 */

/** The responses the index reads. Every other operation stays in the archive, unindexed. */
export enum ResponseKind {
  Likes = "Likes",
  Bookmarks = "Bookmarks",
  TweetDetail = "TweetDetail",
  /** A page of who the account follows, from GraphQL or v1.1 `friends/list.json`. */
  Following = "Following",
  /** A page of who follows the account, from GraphQL or v1.1 `followers/list.json`. */
  Followers = "Followers",
  /** An answer of the login-free embed endpoint. */
  Embed = "Embed",
}

/** The operations, as archive file names spell them, that can hold a response of some kind. */
export const INDEXED_NAME_OPERATIONS: readonly string[] = [
  "Likes",
  "Bookmarks",
  "TweetDetail",
  "Following",
  "Followers",
  "list-json",
  "tweet-result",
];

export enum FollowList {
  Following = "following",
  Followers = "followers",
}

/** Why a response of an indexed kind yielded nothing. */
export enum ResponseProblem {
  /** The file is not a readable response record. */
  Unreadable = "unreadable",
  /** HTTP 200 with a body that is not JSON. */
  NotJson = "not-json",
  /** HTTP 200 with a JSON body that does not match the operation's schema. */
  Shape = "shape",
}

export interface ResponseFacts {
  kind: ResponseKind;
  route: Route;
  /** The tweet the request was about: a TweetDetail's focal tweet, an embed answer's tweet. */
  subject?: string;
  problem?: ResponseProblem;
  sightings: Sightings;
  /**
   * The response holds `subject`'s own conversation: it lists the tweet as an entry of its own,
   * whether that entry shows the tweet, a tombstone, or nothing.
   */
  conversationOf?: string;
  embedOutcome?: EmbedOutcome;
  /** The users a follow-list page lists, in order. */
  followPage?: { list: FollowList; userIds: string[] };
}

/** The GraphQL operations the index reads, by the name that ends their request path. */
const GRAPHQL_KINDS = new Map<string, ResponseKind>([
  ["Likes", ResponseKind.Likes],
  ["Bookmarks", ResponseKind.Bookmarks],
  ["TweetDetail", ResponseKind.TweetDetail],
  ["Following", ResponseKind.Following],
  ["Followers", ResponseKind.Followers],
]);

/** The v1.1 lists the index reads, by the resource before `list.json`. */
const REST_LIST_KINDS = new Map<string, ResponseKind>([
  ["friends", ResponseKind.Following],
  ["followers", ResponseKind.Followers],
]);

/** The kind of response a request URL gets, or undefined for one the index does not read. */
export function responseKindOf(url: URL): ResponseKind | undefined {
  if (url.hostname === EMBED_HOST) {
    return url.pathname === EMBED_PATH ? ResponseKind.Embed : undefined;
  }
  const segments = url.pathname.split("/");
  const last = segments.at(-1) ?? "";
  return last === "list.json"
    ? REST_LIST_KINDS.get(segments.at(-2) ?? "")
    : GRAPHQL_KINDS.get(last);
}

function routeOf(kind: ResponseKind): Route {
  switch (kind) {
    case ResponseKind.Likes:
    case ResponseKind.Bookmarks:
    case ResponseKind.TweetDetail:
    case ResponseKind.Following:
    case ResponseKind.Followers:
      return Route.LoggedIn;
    case ResponseKind.Embed:
      return Route.Embed;
  }
}

function followListOf(kind: ResponseKind.Following | ResponseKind.Followers): FollowList {
  switch (kind) {
    case ResponseKind.Following:
      return FollowList.Following;
    case ResponseKind.Followers:
      return FollowList.Followers;
  }
}

const NO_SIGHTINGS: Sightings = { tweets: [], users: [], tombstones: [] };

const VariablesSchema = z.object({ focalTweetId: z.string().nullish() }).loose();

/** The focal tweet a TweetDetail request named in its `variables`. */
function focalTweetOf(url: URL): string | undefined {
  try {
    const variables = VariablesSchema.safeParse(
      JSON.parse(url.searchParams.get("variables") ?? ""),
    );
    const focal = variables.success ? variables.data.focalTweetId : undefined;
    return isEntityId(focal) ? focal : undefined;
  } catch {
    return undefined;
  }
}

function parseJson(body: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(body) };
  } catch {
    return { ok: false };
  }
}

/** The tweet id a slot's `entryId` names: `tweet-<id>`, or a module item's `…-tweet-<id>`. */
function slotTweetId(entryId: string | undefined): string | undefined {
  const id = /(?:^|-)tweet-(\d+)$/.exec(entryId ?? "")?.[1];
  return isEntityId(id) ? id : undefined;
}

/**
 * A rate-limit or auth error beside the data: what the response withholds may be the error's
 * doing, so nothing in it counts as Twitter withholding a tweet.
 */
function errorsDecide(errors: readonly GraphqlError[]): boolean {
  if (errors.length === 0) {
    return false;
  }
  const kind = classifyGraphqlErrors([...errors]).kind;
  return kind === ReadFailureKind.RateLimited || kind === ReadFailureKind.Auth;
}

/** Everything a tweet timeline shows: each slot's tweet with what it nests, and each tombstone. */
function timelineSightings(
  instructions: TimelineInstruction[] | null | undefined,
  errors: readonly GraphqlError[],
): Sightings {
  const slots = tweetSlotsFromInstructions(instructions);
  const shown = slots.map((slot) => sightingsInTweetResult(slot.result));
  const slotTombstones = slots.flatMap((slot): TombstoneSighting[] => {
    const tweetId = slotTweetId(slot.entryId);
    const tombstone = tombstoneOf(slot.result);
    return tweetId && tombstone ? [{ tweetId, ...tombstone }] : [];
  });
  return {
    tweets: shown.flatMap((part) => part.tweets),
    users: shown.flatMap((part) => part.users),
    tombstones: errorsDecide(errors)
      ? []
      : [...shown.flatMap((part) => part.tombstones), ...slotTombstones],
  };
}

type Outcome = Omit<ResponseFacts, "kind" | "route">;

const SHAPE_PROBLEM: Outcome = { problem: ResponseProblem.Shape, sightings: NO_SIGHTINGS };

function likesFacts(body: unknown): Outcome {
  const decoded = validate(LikesResponseSchema, body);
  if (!decoded.success) {
    return SHAPE_PROBLEM;
  }
  return {
    sightings: timelineSightings(
      decoded.data.data?.user?.result?.timeline?.timeline?.instructions,
      decoded.data.errors ?? [],
    ),
  };
}

function bookmarksFacts(body: unknown): Outcome {
  const decoded = validate(BookmarksResponseSchema, body);
  if (!decoded.success) {
    return SHAPE_PROBLEM;
  }
  return {
    sightings: timelineSightings(
      decoded.data.data?.bookmark_timeline_v2?.timeline?.instructions,
      decoded.data.errors ?? [],
    ),
  };
}

function tweetDetailFacts(record: ArchivedRecord, body: unknown): Outcome {
  const focal = focalTweetOf(record.url);
  const subject = focal === undefined ? {} : { subject: focal };
  const decoded = validate(TweetDetailResponseSchema, body);
  if (!decoded.success) {
    return { ...SHAPE_PROBLEM, ...subject };
  }
  const data = decoded.data.data;
  const errors = decoded.data.errors ?? [];
  const instructions = data?.threaded_conversation_with_injections_v2?.instructions;
  const timeline = timelineSightings(instructions, errors);
  const direct = sightingsInTweetResult(data?.tweetResult?.result);
  const sightings: Sightings = {
    tweets: [...timeline.tweets, ...direct.tweets],
    users: [...timeline.users, ...direct.users],
    tombstones: timeline.tombstones,
  };
  if (focal === undefined) {
    return { sightings };
  }
  const slot = findFocalTweet(instructions, focal);
  if (sightingsInTweetResult(slot.result).tweets[0]?.id === focal) {
    return { ...subject, sightings, conversationOf: focal };
  }
  // The conversation came back without the tweet itself. It still counts as the tweet's own when
  // it lists the tweet as an entry, which is where a tombstone or an empty slot stands for it,
  // unless an error beside the data may be what emptied that entry.
  const listed = tweetSlotsFromInstructions(instructions).some(
    (entry) => slotTweetId(entry.entryId) === focal,
  );
  const conversation = listed && !errorsDecide(errors) ? { conversationOf: focal } : {};
  // The slot's tombstone, if any, is among the timeline's. What is left is Twitter's other
  // explicit verdict: the tweet's own slot, empty, with the tweet named nowhere else.
  const verdict = classifyMissingTweet({
    result: slot.result,
    emptySlot: slot.emptySlot,
    mentionedElsewhere: responseMentionsTweet(data, focal),
    errors,
    status: record.status,
  });
  const missing =
    verdict.kind === ReadFailureKind.NotFound && verdict.reason === ReadFailureReason.Missing;
  return {
    ...subject,
    ...conversation,
    sightings: missing
      ? {
          ...sightings,
          tombstones: [...sightings.tombstones, { tweetId: focal, kind: TombstoneKind.Missing }],
        }
      : sightings,
  };
}

function followPageFacts(list: FollowList, users: readonly (UserSighting | undefined)[]): Outcome {
  const listed = users.flatMap((user) => (user ? [user] : []));
  return {
    sightings: { tweets: [], users: listed, tombstones: [] },
    followPage: { list, userIds: listed.map((user) => user.id) },
  };
}

/** A follow-list page in either form: GraphQL's user timeline, or v1.1's `users` array. */
function followFacts(list: FollowList, record: ArchivedRecord, body: unknown): Outcome {
  if (record.url.pathname.endsWith(".json")) {
    const decoded = validate(RestUserListResponseSchema, body);
    return decoded.success
      ? followPageFacts(list, (decoded.data.users ?? []).map(mapRestUser))
      : SHAPE_PROBLEM;
  }
  const decoded = validate(FollowListResponseSchema, body);
  return decoded.success
    ? followPageFacts(
        list,
        userResultsFromInstructions(
          decoded.data.data?.user?.result?.timeline?.timeline?.instructions,
        ).map(mapUserResult),
      )
    : SHAPE_PROBLEM;
}

function embedFacts(record: ArchivedRecord): Outcome {
  const asked = record.url.searchParams.get("id");
  if (!isEntityId(asked)) {
    return { sightings: NO_SIGHTINGS };
  }
  const answer = readEmbedAnswer(record.status, record.body, asked);
  return {
    subject: asked,
    sightings: answer.sightings,
    ...(answer.outcome === undefined ? {} : { embedOutcome: answer.outcome }),
  };
}

function loggedInFacts(
  kind: Exclude<ResponseKind, ResponseKind.Embed>,
  record: ArchivedRecord,
): Outcome {
  // Only a 200 carries the operation's data; anything else is an error page.
  if (record.status !== 200) {
    const focal = kind === ResponseKind.TweetDetail ? focalTweetOf(record.url) : undefined;
    return { sightings: NO_SIGHTINGS, ...(focal === undefined ? {} : { subject: focal }) };
  }
  const parsed = parseJson(record.body);
  if (!parsed.ok) {
    return { problem: ResponseProblem.NotJson, sightings: NO_SIGHTINGS };
  }
  switch (kind) {
    case ResponseKind.Likes:
      return likesFacts(parsed.value);
    case ResponseKind.Bookmarks:
      return bookmarksFacts(parsed.value);
    case ResponseKind.TweetDetail:
      return tweetDetailFacts(record, parsed.value);
    case ResponseKind.Following:
    case ResponseKind.Followers:
      return followFacts(followListOf(kind), record, parsed.value);
  }
}

/** What `record` shows; undefined when its request is not one the index reads. */
export function factsOfResponse(record: ArchivedRecord): ResponseFacts | undefined {
  const kind = responseKindOf(record.url);
  if (kind === undefined) {
    return undefined;
  }
  const route = routeOf(kind);
  switch (kind) {
    case ResponseKind.Embed:
      return { kind, route, ...embedFacts(record) };
    case ResponseKind.Likes:
    case ResponseKind.Bookmarks:
    case ResponseKind.TweetDetail:
    case ResponseKind.Following:
    case ResponseKind.Followers:
      return { kind, route, ...loggedInFacts(kind, record) };
  }
}
