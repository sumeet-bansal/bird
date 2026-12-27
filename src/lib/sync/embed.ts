import { z } from "zod";

/**
 * Twitter's embed endpoint: one public tweet per request, with its direct parent and usually the
 * tweet it quotes, and no login. A request carries nothing that identifies an account: no cookie,
 * no bearer token, nothing from bird's configuration. The endpoint states no limits, so sync
 * keeps its own.
 */

const EMBED_ENDPOINT = "https://cdn.syndication.twimg.com/tweet-result";
const EMBED_ORIGIN = "https://platform.twitter.com";
const EMBED_TIMEOUT_MS = 20_000;
const TWEET_ID = /^\d{1,20}$/;

/** One request every two seconds, plus up to a second of jitter. */
export const EMBED_INTERVAL_MS = 2000;
export const EMBED_JITTER_MS = 1000;
/** Embed requests allowed in any 24 hours. */
export const EMBED_DAILY_ALLOWANCE = 20_000;
/** This many requests in a row with no answer close the route for the run. */
export const EMBED_SILENCES_BEFORE_STOP = 3;
/**
 * A tweet known to exist, public since 2006. A run asks for it before anything else: only that
 * tweet in the answer opens the route, and only then is a "not found" for another tweet final.
 */
export const EMBED_KNOWN_TWEET_ID = "20";

/**
 * The `token` query parameter: the id scaled by pi, in base 36, without zeros or the point. It
 * and `embedSignature` follow Vercel's `react-tweet` (MIT), which mirrors Twitter's embed script;
 * the endpoint answers 403 to a request without them.
 */
function embedToken(id: string): string {
  return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, "");
}

/**
 * The id-derived query parameters the endpoint requires beside the token: four to ten pairs of
 * names and values drawn from a small generator seeded by the id's characters, as Twitter's own
 * embed script does. The order of the generator's draws is the derivation, so the loop reads the
 * count on every pass.
 */
function embedSignature(id: string): Record<string, string> {
  let seed = 9;
  for (const char of id) {
    seed = Math.imul(seed ^ char.charCodeAt(0), 9 ** 9);
  }
  seed ^= seed >>> 9;
  const rand = (): number => {
    seed += 0x6d2b79f5;
    let hash = seed;
    hash = Math.imul(hash ^ (hash >>> 15), hash | 1);
    hash ^= hash + Math.imul(hash ^ (hash >>> 7), hash | 61);
    return ((hash ^ (hash >>> 14)) >>> 0) / 2 ** 32;
  };
  const byte = (): number => Math.floor(rand() * 256);
  const range = (low: number, high: number): number =>
    Number(((byte() * (high - low)) / 255 + low).toFixed(2));
  const params: Record<string, string> = {};
  for (let index = 0; index < range(4, 10); index += 1) {
    const name = rand().toString(36).slice(2, 8);
    const product = String(Number(id) * byte());
    const digits = product.slice(-range(7, 15)).split("e")[0] || "-1";
    const reversed = digits.split("").toReversed().join("").replace(/0/g, "");
    params[name] = (Number(reversed) * Math.PI).toString(36).replace(".", "8");
  }
  return params;
}

/** The request URL for one tweet. Throws unless `id` is a tweet id. */
export function embedRequestUrl(id: string): string {
  if (!TWEET_ID.test(id)) {
    throw new Error("not a tweet id");
  }
  const url = new URL(EMBED_ENDPOINT);
  url.searchParams.set("id", id);
  url.searchParams.set("lang", "en");
  url.searchParams.set("token", embedToken(id));
  for (const [name, value] of Object.entries(embedSignature(id))) {
    url.searchParams.set(name, value);
  }
  return url.toString();
}

/** What the endpoint did with one request. A fetch never throws: no answer is a result too. */
export type EmbedFetch =
  | { answered: true; url: string; status: number; body: string }
  | { answered: false; url: string; error: string };

export interface EmbedClient {
  fetchTweet(tweetId: string): Promise<EmbedFetch>;
}

/** The real client. The only header it sets is the embed widget's Origin; redirects are answers. */
export class HttpEmbedClient implements EmbedClient {
  constructor(private readonly send: typeof fetch = fetch) {}

  async fetchTweet(tweetId: string): Promise<EmbedFetch> {
    const url = embedRequestUrl(tweetId);
    try {
      const response = await this.send(url, {
        headers: { origin: EMBED_ORIGIN },
        credentials: "omit",
        redirect: "manual",
        signal: AbortSignal.timeout(EMBED_TIMEOUT_MS),
      });
      return { answered: true, url, status: response.status, body: await response.text() };
    } catch (error) {
      return {
        answered: false,
        url,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }
}

export enum EmbedAnswer {
  /** The tweet asked for. */
  Tweet = "tweet",
  /** Twitter withholds the tweet and says so. */
  Tombstone = "tombstone",
  /** HTTP 404: no such tweet. */
  NotFound = "not found",
  /** A 200 in neither shape, or naming another tweet: it settles nothing. */
  Unclear = "unclear",
  /** Any other status: the endpoint is refusing or failing. */
  Refusal = "refusal",
}

const EmbedBodySchema = z
  .object({
    __typename: z.string().nullish(),
    id_str: z.string().nullish(),
    text: z.string().nullish(),
  })
  .loose();

/** What an answer with this status and body says about the tweet asked for. */
export function classifyEmbedAnswer(status: number, body: string, askedId: string): EmbedAnswer {
  if (status === 404) {
    return EmbedAnswer.NotFound;
  }
  if (status !== 200) {
    return EmbedAnswer.Refusal;
  }
  const parsed = ((): z.output<typeof EmbedBodySchema> | undefined => {
    try {
      // The endpoint may send a byte-order mark, which JSON.parse rejects.
      const result = EmbedBodySchema.safeParse(JSON.parse(body.replace(/^\uFEFF/, "")));
      return result.success ? result.data : undefined;
    } catch {
      return undefined;
    }
  })();
  if (parsed?.__typename === "TweetTombstone") {
    return EmbedAnswer.Tombstone;
  }
  const isAsked =
    parsed?.__typename === "Tweet" && parsed.id_str === askedId && typeof parsed.text === "string";
  return isAsked ? EmbedAnswer.Tweet : EmbedAnswer.Unclear;
}
