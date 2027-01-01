/**
 * Validates the shared GraphQL schemas against the local response archive, by hand:
 *
 *   bun scripts/check-archive-schemas.ts [--per-operation N] [--operation Name]
 *
 * Samples up to N files per operation, evenly spaced through that operation's files in time order
 * (first and last included), and checks (a) every `tweet_results.result`, `tweetResult.result`,
 * `user_results.result`, and timeline instruction and entry in each body against the shared
 * schemas, and (b) the whole body against the operation's envelope schema when one is registered.
 * Prints per-operation counts and the most frequent distinct failing issue paths, never payload
 * values: the archive holds other people's data. Exits 1 on any failure.
 * Reads only the local archive.
 */
import { readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { parseArgs } from "node:util";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import { loadConfig } from "../src/cli/config.js";
import { DecodeError, decodeText, formatIssuePath } from "../src/lib/decode.js";
import {
  GraphqlErrorsEnvelopeSchema,
  GraphqlTweetResultSchema,
  GraphqlUserResultSchema,
  TimelineEntrySchema,
  TimelineInstructionSchema,
} from "../src/lib/graphql-schemas.js";
import {
  CreateTweetResponseSchema,
  FriendshipMutationResponseSchema,
  FriendshipsRestResponseSchema,
  MediaUploadInitResponseSchema,
  MediaUploadProcessingResponseSchema,
  StatusUpdateResponseSchema,
  TweetMutationResponseSchema,
} from "../src/lib/mutation-schemas.js";
import { resolveStoreDir, storePaths } from "../src/lib/store/location.js";
import {
  BookmarkFolderTimelineResponseSchema,
  BookmarksResponseSchema,
  HomeTimelineResponseSchema,
  LikesResponseSchema,
  UserTweetsResponseSchema,
} from "../src/lib/timeline-response-schemas.js";
import {
  ListLatestTweetsTimelineResponseSchema,
  ListMembershipsResponseSchema,
  ListOwnershipsResponseSchema,
} from "../src/lib/twitter-client-lists.js";
import { TweetResultsResponseSchema } from "../src/lib/twitter-client-read-many.js";
import { SearchTimelineResponseSchema } from "../src/lib/twitter-client-search.js";
import { TweetDetailResponseSchema } from "../src/lib/twitter-client-tweet-detail.js";
import {
  AboutAccountQueryResponseSchema,
  FollowListResponseSchema,
  UserByScreenNameResponseSchema,
} from "../src/lib/users-schemas.js";

const DEFAULT_PER_OPERATION = 200;
const MAX_FAILURES_SHOWN = 8;

/** Whole-body schemas by operation name; an operation without one gets only the node checks. */
const ENVELOPE_SCHEMAS: Partial<Record<string, z.ZodType>> = {
  AboutAccountQuery: AboutAccountQueryResponseSchema,
  Following: FollowListResponseSchema,
  UserByScreenName: UserByScreenNameResponseSchema,
  BookmarkFolderTimeline: BookmarkFolderTimelineResponseSchema,
  Bookmarks: BookmarksResponseSchema,
  HomeLatestTimeline: HomeTimelineResponseSchema,
  HomeTimeline: HomeTimelineResponseSchema,
  Likes: LikesResponseSchema,
  UserTweets: UserTweetsResponseSchema,
  ListLatestTweetsTimeline: ListLatestTweetsTimelineResponseSchema,
  ListMemberships: ListMembershipsResponseSchema,
  ListOwnerships: ListOwnershipsResponseSchema,
  SearchTimeline: SearchTimelineResponseSchema,
  TweetDetail: TweetDetailResponseSchema,
  TweetResultsByRestIds: TweetResultsResponseSchema,

  // Mutations: posting, media, engagement, bookmarks, follow. REST endpoints archive under their
  // last path segment: `create-json` is friendships/create.json and also media/metadata/create.json,
  // whose body is empty and so never reaches a schema; every media/upload.json command is
  // `upload-json`, so its bodies must satisfy both the INIT and the processing read paths.
  CreateBookmark: TweetMutationResponseSchema,
  CreateFriendship: FriendshipMutationResponseSchema,
  CreateRetweet: TweetMutationResponseSchema,
  CreateTweet: CreateTweetResponseSchema,
  DeleteBookmark: TweetMutationResponseSchema,
  DeleteRetweet: TweetMutationResponseSchema,
  DestroyFriendship: FriendshipMutationResponseSchema,
  FavoriteTweet: TweetMutationResponseSchema,
  UnfavoriteTweet: TweetMutationResponseSchema,
  "create-json": FriendshipsRestResponseSchema,
  "destroy-json": FriendshipsRestResponseSchema,
  "update-json": StatusUpdateResponseSchema,
  "upload-json": z.intersection(MediaUploadInitResponseSchema, MediaUploadProcessingResponseSchema),
};

/** What `archiveResponse` writes; only `body` is read here. */
const ArchivedResponseSchema = z.object({ body: z.string() }).loose();

enum NodeKind {
  Tweet = "tweet",
  User = "user",
  Instruction = "instruction",
  Entry = "entry",
  Errors = "errors",
  Envelope = "envelope",
}

function schemaFor(kind: NodeKind, operation: string): z.ZodType | undefined {
  switch (kind) {
    case NodeKind.Tweet:
      return GraphqlTweetResultSchema;
    case NodeKind.User:
      return GraphqlUserResultSchema;
    case NodeKind.Instruction:
      return TimelineInstructionSchema;
    case NodeKind.Entry:
      return TimelineEntrySchema;
    case NodeKind.Errors:
      return GraphqlErrorsEnvelopeSchema;
    case NodeKind.Envelope:
      return ENVELOPE_SCHEMAS[operation];
  }
}

type Node = { kind: NodeKind; value: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Every shared-schema node in a decoded body, found by the key that holds it. */
function collectNodes(value: unknown, nodes: Node[]): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectNodes(item, nodes);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const [key, nested] of Object.entries(value)) {
    // `tweetResult` holds the tweet of a by-id lookup, or the list of them a batch lookup answers.
    if (key === "tweet_results" || key === "tweetResult" || key === "user_results") {
      for (const holder of Array.isArray(nested) ? nested : [nested]) {
        if (isRecord(holder) && "result" in holder) {
          nodes.push({
            kind: key === "user_results" ? NodeKind.User : NodeKind.Tweet,
            value: holder["result"],
          });
        }
      }
    }
    if (key === "instructions" && Array.isArray(nested)) {
      for (const instruction of nested) {
        nodes.push({ kind: NodeKind.Instruction, value: instruction });
        if (isRecord(instruction)) {
          if (Array.isArray(instruction["entries"])) {
            for (const entry of instruction["entries"]) {
              nodes.push({ kind: NodeKind.Entry, value: entry });
            }
          }
          if ("entry" in instruction) {
            nodes.push({ kind: NodeKind.Entry, value: instruction["entry"] });
          }
        }
      }
    }
    collectNodes(nested, nodes);
  }
}

/** The JS type at `issuePath` inside `value`: a type name, never the value itself. */
function typeAt(value: unknown, issuePath: ReadonlyArray<PropertyKey>): string {
  let current = value;
  for (const segment of issuePath) {
    if (Array.isArray(current) && typeof segment === "number") {
      current = current[segment];
    } else if (isRecord(current) && typeof segment === "string") {
      current = current[segment];
    } else {
      return "unreachable";
    }
  }
  if (current === null) {
    return "null";
  }
  return Array.isArray(current) ? "array" : typeof current;
}

function describeIssues(kind: NodeKind, error: z.ZodError, value: unknown): string[] {
  return error.issues.map((issue) => {
    const issuePath = formatIssuePath(issue.path);
    const expected = issue.code === "invalid_type" ? ` expected ${issue.expected}` : "";
    return `${kind} ${issuePath}: ${issue.code}${expected}, got ${typeAt(value, issue.path)}`;
  });
}

type OperationStats = {
  files: number;
  nonJsonBodies: number;
  nodes: number;
  failures: number;
  distinctFailures: Map<string, number>;
};

function listArchiveFiles(root: string): string[] {
  return readdirSync(root, { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json.gz") && !path.basename(name).startsWith("."))
    .map((name) => path.join(root, name));
}

/** The operation segment of `<stamp>-<Operation>-<id>.json.gz`; the stamp ends in `Z`. */
function operationOf(file: string): string {
  const match = /Z-(.+)-[0-9a-f]{8}\.json\.gz$/.exec(path.basename(file));
  return match?.[1] ?? "unknown";
}

/** Up to `count` items spread evenly across `items`, first and last included. */
function spread<T>(items: T[], count: number): T[] {
  if (items.length <= count) {
    return items;
  }
  if (count <= 1) {
    return items.slice(0, count);
  }
  const step = (items.length - 1) / (count - 1);
  const picked = new Set(Array.from({ length: count }, (_, index) => Math.round(index * step)));
  return items.filter((_, index) => picked.has(index));
}

function checkFile(file: string, operation: string, stats: OperationStats): void {
  stats.files += 1;
  const archived = decodeText(
    gunzipSync(readFileSync(file)).toString("utf8"),
    ArchivedResponseSchema,
    operation,
  );
  let body: unknown;
  try {
    body = decodeText(archived.body, z.unknown(), operation);
  } catch (error) {
    if (error instanceof DecodeError) {
      stats.nonJsonBodies += 1;
      return;
    }
    throw error;
  }

  const nodes: Node[] = [{ kind: NodeKind.Errors, value: body }];
  if (ENVELOPE_SCHEMAS[operation]) {
    nodes.push({ kind: NodeKind.Envelope, value: body });
  }
  collectNodes(body, nodes);

  for (const node of nodes) {
    const schema = schemaFor(node.kind, operation);
    if (!schema) {
      continue;
    }
    stats.nodes += 1;
    const result = schema.safeParse(node.value);
    if (result.success) {
      continue;
    }
    stats.failures += 1;
    for (const line of describeIssues(node.kind, result.error, node.value)) {
      stats.distinctFailures.set(line, (stats.distinctFailures.get(line) ?? 0) + 1);
    }
  }
}

function main(): number {
  const { values } = parseArgs({
    options: {
      "per-operation": { type: "string", default: String(DEFAULT_PER_OPERATION) },
      operation: { type: "string" },
    },
  });
  const perOperation = Number.parseInt(values["per-operation"], 10);
  if (!Number.isInteger(perOperation) || perOperation < 1) {
    console.error("--per-operation takes a positive integer");
    return 2;
  }
  const home = homedir();
  const config = loadConfig(home);
  const root = storePaths(resolveStoreDir({ configured: config.storeDir, home })).archive;

  // File names start with an ISO timestamp, so name order is time order.
  const byOperation = new Map<string, string[]>();
  for (const file of listArchiveFiles(root).toSorted((a, b) =>
    path.basename(a).localeCompare(path.basename(b)),
  )) {
    const operation = operationOf(file);
    const group = byOperation.get(operation);
    if (group) {
      group.push(file);
    } else {
      byOperation.set(operation, [file]);
    }
  }
  const operations = [...byOperation.keys()]
    .filter((operation) => !values.operation || operation === values.operation)
    .toSorted();
  if (operations.length === 0) {
    console.error(`No archived files for ${values.operation ?? "any operation"} under ${root}.`);
    return 2;
  }

  let totalFailures = 0;
  const rows: string[] = [];
  for (const operation of operations) {
    const files = byOperation.get(operation) ?? [];
    const stats: OperationStats = {
      files: 0,
      nonJsonBodies: 0,
      nodes: 0,
      failures: 0,
      distinctFailures: new Map(),
    };
    for (const file of spread(files, perOperation)) {
      checkFile(file, operation, stats);
    }
    totalFailures += stats.failures;
    rows.push(
      [
        operation.padEnd(22),
        `${stats.files}/${files.length}`.padStart(14),
        String(stats.nonJsonBodies).padStart(9),
        String(stats.nodes).padStart(10),
        String(stats.failures).padStart(9),
      ].join(" "),
    );
    const shown = [...stats.distinctFailures.entries()]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, MAX_FAILURES_SHOWN);
    for (const [line, count] of shown) {
      rows.push(`    ${count}x ${line}`);
    }
  }

  console.log(
    [
      "operation".padEnd(22),
      "files".padStart(14),
      "non-json".padStart(9),
      "nodes".padStart(10),
      "failures".padStart(9),
    ].join(" "),
  );
  console.log(rows.join("\n"));
  return totalFailures > 0 ? 1 : 0;
}

process.exit(main());
