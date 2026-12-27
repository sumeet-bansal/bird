import { z } from "zod";
import type { TweetCard, TweetLink } from "../tweet-references.js";
import { type EntityState, newestResponse, type Registers, type StampOf } from "./merge.js";
import {
  type MediaRecord,
  Route,
  tweetPublishedAt,
  type TweetFields,
  type UserFields,
} from "./records.js";

/**
 * The `tweets` and `users` rows, and the two-way mapping between a row and the merge state it
 * stores. A row holds each field's value once, in the columns readers use, plus the response
 * that supplied each: `response` names the newest of them and `field_responses` the fields that
 * came from another. Nothing is filled in with a default, so a row read back gives exactly the
 * state that wrote it.
 */

function jsonColumn<T extends z.ZodType>(schema: T) {
  return z.string().transform((text, context): z.output<T> => {
    const parsed = schema.safeParse(JSON.parse(text));
    if (parsed.success) {
      return parsed.data;
    }
    context.addIssue({ code: "custom", message: "column does not match its schema" });
    return z.NEVER;
  });
}

const LinkSchema = z.object({ url: z.string(), expandedUrl: z.string(), displayUrl: z.string() });

const MediaSchema = z.object({
  kind: z.enum(["photo", "video", "animated_gif"]),
  imageUrl: z.string(),
  alt: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  videoUrl: z.string().optional(),
  durationMs: z.number().optional(),
});

const CardSchema = z.object({
  name: z.string(),
  title: z.string().optional(),
  description: z.string().optional(),
  domain: z.string().optional(),
  url: z.string().optional(),
  imageUrl: z.string().optional(),
});

const ArticleSchema = z.object({
  title: z.string(),
  preview: z.string().optional(),
  coverUrl: z.string().optional(),
  body: z.string().optional(),
});

const MetricsSchema = z.object({
  likes: z.number().optional(),
  reposts: z.number().optional(),
  replies: z.number().optional(),
  quotes: z.number().optional(),
  bookmarks: z.number().optional(),
  views: z.number().optional(),
  videoViews: z.number().optional(),
});
type Metrics = z.output<typeof MetricsSchema>;

const FieldResponsesSchema = z.record(z.string(), z.string());

const SeenColumns = {
  route: z.enum(Route),
  first_seen_at: z.string(),
  last_seen_at: z.string(),
  response: z.string(),
  field_responses: jsonColumn(FieldResponsesSchema).nullable(),
};

export const TweetRowSchema = z.object({
  id: z.string(),
  author_id: z.string().nullable(),
  published_at: z.number(),
  created_at: z.string().nullable(),
  text: z.string(),
  lang: z.string().nullable(),
  conversation_id: z.string().nullable(),
  in_reply_to_id: z.string().nullable(),
  in_reply_to_user_id: z.string().nullable(),
  quoted_id: z.string().nullable(),
  retweeted_id: z.string().nullable(),
  is_note: z.number(),
  text_truncated: z.number(),
  media: jsonColumn(z.array(MediaSchema)),
  links: jsonColumn(z.array(LinkSchema)),
  card: jsonColumn(CardSchema).nullable(),
  article: jsonColumn(ArticleSchema).nullable(),
  metrics: jsonColumn(MetricsSchema).nullable(),
  ...SeenColumns,
});
type TweetRow = z.output<typeof TweetRowSchema>;

export const UserRowSchema = z.object({
  id: z.string(),
  screen_name: z.string().nullable(),
  name: z.string().nullable(),
  description: z.string().nullable(),
  avatar_url: z.string().nullable(),
  verified: z.number().nullable(),
  following: z.number().nullable(),
  followed_by: z.number().nullable(),
  followers: z.number().nullable(),
  ...SeenColumns,
});
type UserRow = z.output<typeof UserRowSchema>;

/** A row as bound to an insert: JSON columns as text. */
export type StoredRow = Record<string, string | number | null>;

/** Builds a state's registers field by field, naming each one's response. */
function registersOf<F>(
  values: { [K in keyof F]: F[K] | null | undefined },
  row: { response: string; field_responses: Record<string, string> | null },
): Registers<F> {
  const registers: Registers<F> = {};
  for (const key of Object.keys(values)) {
    // `Object.keys` types keys as strings; these are the keys of `values`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion
    const field = key as keyof F & string;
    const value = values[field];
    if (value !== undefined && value !== null) {
      registers[field] = { value, response: row.field_responses?.[field] ?? row.response };
    }
  }
  return registers;
}

/** The response each field came from, for the fields that did not come from `response`. */
function fieldResponsesOf<F>(fields: Registers<F>, response: string): string | null {
  const others = Object.entries<{ response: string } | undefined>(fields)
    .flatMap(([field, register]): [string, string][] =>
      register && register.response !== response ? [[field, register.response]] : [],
    )
    .toSorted(([a], [b]) => (a < b ? -1 : 1));
  return others.length === 0 ? null : JSON.stringify(Object.fromEntries(others));
}

function seenColumns<F>(state: EntityState<F>, stampOf: StampOf): StoredRow {
  const response = newestResponse(state.fields, stampOf);
  if (response === undefined) {
    throw new Error("an index row needs at least one field");
  }
  return {
    route: state.route,
    first_seen_at: state.firstSeenAt,
    last_seen_at: state.lastSeenAt,
    response,
    field_responses: fieldResponsesOf(state.fields, response),
  };
}

function flag(value: boolean | undefined): number | null {
  if (value === undefined) {
    return null;
  }
  return value ? 1 : 0;
}

function truth(value: number | null): boolean | undefined {
  return value === null ? undefined : value !== 0;
}

/** `value`'s defined fields in the order of `keys`, so equal values always give equal text. */
function ordered<T extends object>(value: T, keys: readonly (keyof T & string)[]): Partial<T> {
  // The entries are `value`'s own, under a subset of its keys.
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion
  return Object.fromEntries(
    keys.flatMap((key) => (value[key] === undefined ? [] : [[key, value[key]]])),
  ) as Partial<T>;
}

/** The JSON of `value`'s defined fields in the order of `keys`; null when it has none. */
function orderedJson<T extends object>(
  value: T | undefined,
  keys: readonly (keyof T & string)[],
): string | null {
  const fields = value === undefined ? {} : ordered(value, keys);
  return Object.keys(fields).length === 0 ? null : JSON.stringify(fields);
}

const LINK_KEYS = ["url", "expandedUrl", "displayUrl"] as const;
const MEDIA_KEYS = [
  "kind",
  "imageUrl",
  "alt",
  "width",
  "height",
  "videoUrl",
  "durationMs",
] as const;
const CARD_KEYS = ["name", "title", "description", "domain", "url", "imageUrl"] as const;
const ARTICLE_KEYS = ["title", "preview", "coverUrl", "body"] as const;
const METRIC_KEYS = [
  "likes",
  "reposts",
  "replies",
  "quotes",
  "bookmarks",
  "views",
  "videoViews",
] as const;

export function tweetRowOf(
  id: string,
  state: EntityState<TweetFields>,
  stampOf: StampOf,
): StoredRow {
  const value = <K extends keyof TweetFields>(field: K): TweetFields[K] | undefined =>
    state.fields[field]?.value;
  const body = value("body");
  const media = value("media");
  if (!body || !media) {
    throw new Error("a tweet sighting carries its text and its media list");
  }
  const title = value("articleTitle");
  const metrics: Metrics = {
    likes: value("likes"),
    reposts: value("reposts"),
    replies: value("replies"),
    quotes: value("quotes"),
    bookmarks: value("bookmarks"),
    views: value("views"),
    videoViews: value("videoViews"),
  };
  return {
    id,
    author_id: value("authorId") ?? null,
    published_at: tweetPublishedAt(id, value("createdAt")),
    created_at: value("createdAt") ?? null,
    text: body.text,
    lang: value("lang") ?? null,
    conversation_id: value("conversationId") ?? null,
    in_reply_to_id: value("inReplyToId") ?? null,
    in_reply_to_user_id: value("inReplyToUserId") ?? null,
    quoted_id: value("quotedId") ?? null,
    retweeted_id: value("retweetedId") ?? null,
    is_note: body.isNote ? 1 : 0,
    text_truncated: body.truncated ? 1 : 0,
    media: JSON.stringify(media.map((item) => ordered(item, MEDIA_KEYS))),
    links: JSON.stringify(body.links.map((link) => ordered(link, LINK_KEYS))),
    card: orderedJson(value("card"), CARD_KEYS),
    article:
      title === undefined
        ? null
        : orderedJson<z.output<typeof ArticleSchema>>(
            {
              title,
              preview: value("articlePreview"),
              coverUrl: value("articleCoverUrl"),
              body: value("articleBody"),
            },
            ARTICLE_KEYS,
          ),
    metrics: orderedJson(metrics, METRIC_KEYS),
    ...seenColumns(state, stampOf),
  };
}

export function tweetStateOf(row: TweetRow): EntityState<TweetFields> {
  // The schema checked each column's shape; these name the columns' element types.
  const links: TweetLink[] = row.links;
  const media: MediaRecord[] = row.media;
  const card: TweetCard | null = row.card;
  const fields = registersOf<TweetFields>(
    {
      authorId: row.author_id,
      createdAt: row.created_at,
      body: {
        text: row.text,
        links,
        isNote: row.is_note !== 0,
        truncated: row.text_truncated !== 0,
      },
      lang: row.lang,
      conversationId: row.conversation_id,
      inReplyToId: row.in_reply_to_id,
      inReplyToUserId: row.in_reply_to_user_id,
      quotedId: row.quoted_id,
      retweetedId: row.retweeted_id,
      media,
      card,
      articleTitle: row.article?.title,
      articlePreview: row.article?.preview,
      articleCoverUrl: row.article?.coverUrl,
      articleBody: row.article?.body,
      likes: row.metrics?.likes,
      reposts: row.metrics?.reposts,
      replies: row.metrics?.replies,
      quotes: row.metrics?.quotes,
      bookmarks: row.metrics?.bookmarks,
      views: row.metrics?.views,
      videoViews: row.metrics?.videoViews,
    },
    row,
  );
  return {
    route: row.route,
    fields,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}

export function userRowOf(id: string, state: EntityState<UserFields>, stampOf: StampOf): StoredRow {
  const value = <K extends keyof UserFields>(field: K): UserFields[K] | undefined =>
    state.fields[field]?.value;
  return {
    id,
    screen_name: value("screenName") ?? null,
    name: value("name") ?? null,
    description: value("description") ?? null,
    avatar_url: value("avatarUrl") ?? null,
    verified: flag(value("verified")),
    following: flag(value("following")),
    followed_by: flag(value("followedBy")),
    followers: value("followers") ?? null,
    ...seenColumns(state, stampOf),
  };
}

export function userStateOf(row: UserRow): EntityState<UserFields> {
  const fields = registersOf<UserFields>(
    {
      screenName: row.screen_name,
      name: row.name,
      description: row.description,
      avatarUrl: row.avatar_url,
      verified: truth(row.verified),
      following: truth(row.following),
      followedBy: truth(row.followed_by),
      followers: row.followers,
    },
    row,
  );
  return {
    route: row.route,
    fields,
    firstSeenAt: row.first_seen_at,
    lastSeenAt: row.last_seen_at,
  };
}
