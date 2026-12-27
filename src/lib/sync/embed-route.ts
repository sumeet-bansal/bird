import { newArchiveId, writeArchiveEntry } from "../response-archive.js";
import {
  classifyEmbedAnswer,
  EMBED_DAILY_ALLOWANCE,
  EMBED_INTERVAL_MS,
  EMBED_JITTER_MS,
  EMBED_KNOWN_TWEET_ID,
  EMBED_SILENCES_BEFORE_STOP,
  EmbedAnswer,
  type EmbedClient,
} from "./embed.js";
import { embedRequestsInWindow, type SyncStateStore } from "./state.js";

export type EmbedRouteDeps = {
  client: EmbedClient;
  state: SyncStateStore;
  archive: string;
  now: () => Date;
  sleep: (ms: number) => Promise<void>;
  random: () => number;
};

/**
 * The embed endpoint as one run uses it: one request at a time at its own pace, under its own
 * daily allowance, each answer archived before anything acts on it. The route opens only when
 * the endpoint answers the run's first request with a tweet known to exist, and closes for the
 * rest of the run at the first refusal, at three requests in a row with no answer, or when the
 * allowance is spent. It sends no credentials, so neither the halt nor the request cap applies.
 */
export class EmbedRoute {
  /** Undefined until the known tweet has been asked for. */
  private open: boolean | undefined;
  private silences = 0;
  private lastAt: number | undefined;
  /** Requests this run sent, the known-tweet check included. */
  requests = 0;
  /** The tweet the last request asked for: the known one when the check closed the route. */
  lastRequested: string | undefined;

  constructor(private readonly deps: EmbedRouteDeps) {}

  get closed(): boolean {
    return this.open === false;
  }

  /**
   * Asks for one tweet. Returns what the answer says and its archive record, or undefined when
   * the route is closed or the request got no answer. Throws when an answer can't be archived.
   */
  async ask(tweetId: string): Promise<{ answer: EmbedAnswer; response: string } | undefined> {
    if (this.open === undefined) {
      const check = await this.fetch(EMBED_KNOWN_TWEET_ID);
      this.open = this.open !== false && check?.answer === EmbedAnswer.Tweet;
    }
    return this.open ? this.fetch(tweetId) : undefined;
  }

  private async fetch(
    tweetId: string,
  ): Promise<{ answer: EmbedAnswer; response: string } | undefined> {
    const { now, state, sleep } = this.deps;
    if (embedRequestsInWindow(state.current.embedHours, now()) >= EMBED_DAILY_ALLOWANCE) {
      this.open = false;
      return undefined;
    }
    if (this.lastAt !== undefined) {
      const eligible = this.lastAt + EMBED_INTERVAL_MS + this.deps.random() * EMBED_JITTER_MS;
      const wait = eligible - now().getTime();
      if (wait > 0) {
        await sleep(wait);
      }
    }
    state.recordEmbedRequest(now());
    this.requests += 1;
    this.lastRequested = tweetId;
    this.lastAt = now().getTime();
    const result = await this.deps.client.fetchTweet(tweetId);
    if (!result.answered) {
      this.silences += 1;
      if (this.silences >= EMBED_SILENCES_BEFORE_STOP) {
        this.open = false;
      }
      return undefined;
    }
    this.silences = 0;
    const response = writeArchiveEntry(
      this.deps.archive,
      {
        archivedAt: now().toISOString(),
        method: "GET",
        url: result.url,
        status: result.status,
        rateLimit: {},
        body: result.body,
      },
      newArchiveId(),
    );
    const answer = classifyEmbedAnswer(result.status, result.body, tweetId);
    if (answer === EmbedAnswer.Refusal) {
      this.open = false;
    }
    return { answer, response };
  }
}
