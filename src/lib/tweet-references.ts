import { validate } from "./decode.js";
import {
  type GraphqlTweetResult,
  GraphqlTweetResultSchema,
  type GraphqlUrlEntity,
} from "./graphql-schemas.js";
import { unwrapTweetResult } from "./tweet-mapping.js";

/**
 * What a tweet points at: the links in its text, its link card, and the tweets it quotes and
 * reposts.
 */

/** A link in a tweet's text. */
export interface TweetLink {
  /** The t.co short form that stands in the text. */
  url: string;
  expandedUrl: string;
  /** The form Twitter displays; the expanded URL when Twitter sends none. */
  displayUrl: string;
}

/** A link card: the preview Twitter renders under a tweet for a URL, a poll, a player, and so on. */
export interface TweetCard {
  /** The card's kind, such as `summary_large_image`. */
  name: string;
  title?: string;
  description?: string;
  domain?: string;
  url?: string;
  imageUrl?: string;
}

function nonEmpty(value: string | null | undefined): string | undefined {
  return value ? value : undefined;
}

/** A link entity as a `TweetLink`, when it carries both its short and its expanded form. */
export function mapLink(entity: GraphqlUrlEntity): TweetLink | undefined {
  const url = nonEmpty(entity.url);
  const expandedUrl = nonEmpty(entity.expanded_url);
  if (!url || !expandedUrl) {
    return undefined;
  }
  return { url, expandedUrl, displayUrl: nonEmpty(entity.display_url) ?? expandedUrl };
}

/**
 * The links of a tweet's text. A long post lists the links of its whole text under its note; any
 * other tweet lists them in its entities.
 */
export function extractLinks(result: GraphqlTweetResult): TweetLink[] {
  const note = result.note_tweet?.note_tweet_results?.result;
  const entities = nonEmpty(note?.text) ? note?.entity_set?.urls : result.legacy?.entities?.urls;
  return (entities ?? []).flatMap((entity) => {
    const link = mapLink(entity);
    return link ? [link] : [];
  });
}

/** A card's image fields, best first. */
const CARD_IMAGE_KEYS = [
  "photo_image_full_size_original",
  "thumbnail_image_original",
  "summary_photo_image_original",
  "player_image_original",
];

/** One of a card's fields, looked up by its key. */
export type CardBinding = { text?: string; imageUrl?: string };

/** A card from its kind, its own URL, and a lookup over its fields. */
export function cardFromBindings(
  name: string,
  cardUrl: string | undefined,
  binding: (key: string) => CardBinding | undefined,
): TweetCard {
  const title = binding("title")?.text;
  const description = binding("description")?.text;
  const domain = binding("vanity_url")?.text ?? binding("domain")?.text;
  const url = binding("card_url")?.text ?? cardUrl;
  const imageUrl = CARD_IMAGE_KEYS.map((key) => binding(key)?.imageUrl).find(
    (found) => found !== undefined,
  );
  return {
    name,
    ...(title === undefined ? {} : { title }),
    ...(description === undefined ? {} : { description }),
    ...(domain === undefined ? {} : { domain }),
    ...(url === undefined ? {} : { url }),
    ...(imageUrl === undefined ? {} : { imageUrl }),
  };
}

/** The tweet's link card, when it has one. */
export function extractCard(result: GraphqlTweetResult): TweetCard | undefined {
  const card = result.card?.legacy;
  const name = nonEmpty(card?.name);
  if (!card || !name) {
    return undefined;
  }
  const bindings = card.binding_values ?? [];
  return cardFromBindings(name, nonEmpty(card.url), (key) => {
    const value = bindings.find((binding) => binding.key === key)?.value;
    if (!value) {
      return undefined;
    }
    const text = nonEmpty(value.string_value);
    const imageUrl = nonEmpty(value.image_value?.url);
    return {
      ...(text === undefined ? {} : { text }),
      ...(imageUrl === undefined ? {} : { imageUrl }),
    };
  });
}

/** The result a tweet quotes, as Twitter nested it: a tweet, a tombstone, or absent. */
export function quotedResult(result: GraphqlTweetResult): GraphqlTweetResult | undefined {
  return result.quoted_status_result?.result ?? undefined;
}

/**
 * The result a repost reposts, as Twitter nested it. The tweet schema leaves it undecoded, so it
 * is decoded here; one that does not match the schema reads as absent, like a timeline entry
 * that does not.
 */
export function repostedResult(result: GraphqlTweetResult): GraphqlTweetResult | undefined {
  const nested = result.legacy?.retweeted_status_result?.result;
  if (nested === undefined || nested === null) {
    return undefined;
  }
  const decoded = validate(GraphqlTweetResultSchema, nested);
  return decoded.success ? decoded.data : undefined;
}

/** The id of the tweet this one quotes: the nested tweet's, else the id Twitter states beside it. */
export function quotedTweetId(result: GraphqlTweetResult): string | undefined {
  return (
    nonEmpty(unwrapTweetResult(quotedResult(result))?.rest_id) ??
    nonEmpty(result.legacy?.quoted_status_id_str)
  );
}

/** The id of the tweet this one reposts: the nested tweet's, else the id Twitter states beside it. */
export function repostedTweetId(result: GraphqlTweetResult): string | undefined {
  return (
    nonEmpty(unwrapTweetResult(repostedResult(result))?.rest_id) ??
    nonEmpty(result.legacy?.retweeted_status_id_str)
  );
}
