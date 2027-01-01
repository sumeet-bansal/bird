import { randomBytes, randomUUID } from "node:crypto";
import { queryIdCandidates } from "./query-id-sequence.js";
import { accountGate, type RequestGate } from "./request-gate.js";
import { addFeatureOverrides } from "./runtime-features.js";
import { runtimeQueryIds } from "./runtime-query-ids.js";
import { sleep } from "./sleep.js";
import { normalizeQuoteDepth } from "./tweet-mapping.js";
import {
  type OperationName,
  QUERY_IDS,
  TARGET_QUERY_ID_OPERATIONS,
  TWITTER_API_BASE,
  TWITTER_GRAPHQL_POST_URL,
} from "./twitter-client-constants.js";
import type { CurrentUserResult, TwitterClientOptions } from "./twitter-client-types.js";

const MISSING_FEATURES_REGEX = /features cannot be null:\s*([a-z0-9_,\s]+)/i;
const FEATURE_FLAG_NAME_REGEX = /^[a-z][a-z0-9_]*$/i;

/** Marker appended by truncateErrorBody when a response body was cut off. */
const ERROR_BODY_TRUNCATION_MARKER = "…";
const ERROR_BODY_MAX_CHARS = 400;

/**
 * Truncate an error-response body for inclusion in an error string, appending a
 * marker so downstream parsers (parseMissingFeatureFlags) can tell that the
 * final token may have been cut mid-name.
 */
export function truncateErrorBody(text: string): string {
  if (text.length <= ERROR_BODY_MAX_CHARS) {
    return text;
  }
  return `${text.slice(0, ERROR_BODY_MAX_CHARS)}${ERROR_BODY_TRUNCATION_MARKER}`;
}

/** Parse missing feature flag names from an X GraphQL 336-style error message. */
export function parseMissingFeatureFlags(error: string): string[] | null {
  const match = MISSING_FEATURES_REGEX.exec(error);
  if (!match?.[1]) {
    return null;
  }
  const names = match[1]
    .split(",")
    .map((name) => name.trim())
    .filter((name) => FEATURE_FLAG_NAME_REGEX.test(name));
  // If the flag list runs right up against the truncation marker, the final
  // token may be a mid-name fragment of a real flag — drop it rather than
  // persisting a corrupted name.
  const captureEnd = match.index + match[0].length;
  if (error[captureEnd] === ERROR_BODY_TRUNCATION_MARKER && names.length > 0) {
    names.pop();
  }
  return names.length > 0 ? names : null;
}

// TS mixin base constructor requirement.
export type AbstractConstructor<T = object> = abstract new (...args: any[]) => T;
export type Mixin<TBase extends AbstractConstructor<TwitterClientBase>, TAdded> = abstract new (
  ...args: ConstructorParameters<TBase>
) => TwitterClientBase & TAdded;

export abstract class TwitterClientBase {
  protected authToken: string;
  protected ct0: string;
  protected cookieHeader: string;
  protected userAgent: string;
  protected timeoutMs?: number;
  protected quoteDepth: number;
  protected clientUuid: string;
  protected clientDeviceId: string;
  protected clientUserId?: string;
  private autoRefreshQueryIds: boolean;
  private readonly gate: RequestGate;
  private readonly fetchImpl: typeof fetch | undefined;

  constructor(options: TwitterClientOptions) {
    if (!options.cookies.authToken || !options.cookies.ct0) {
      throw new Error("Both authToken and ct0 cookies are required");
    }
    this.authToken = options.cookies.authToken;
    this.ct0 = options.cookies.ct0;
    this.cookieHeader =
      options.cookies.cookieHeader || `auth_token=${this.authToken}; ct0=${this.ct0}`;
    this.userAgent =
      options.userAgent ||
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
    this.timeoutMs = options.timeoutMs;
    this.autoRefreshQueryIds = options.autoRefreshQueryIds ?? true;
    this.gate = options.gate ?? accountGate;
    this.fetchImpl = options.fetch;
    this.quoteDepth = normalizeQuoteDepth(options.quoteDepth);
    this.clientUuid = randomUUID();
    this.clientDeviceId = randomUUID();
  }

  protected abstract getCurrentUser(): Promise<CurrentUserResult>;

  protected async sleep(ms: number): Promise<void> {
    await sleep(ms);
  }

  protected async getQueryId(operationName: OperationName): Promise<string> {
    if (
      this.autoRefreshQueryIds &&
      process.env.NODE_ENV !== "test" &&
      !(await runtimeQueryIds.getSnapshotInfo())?.isFresh
    ) {
      await runtimeQueryIds.refreshIfStale(TARGET_QUERY_ID_OPERATIONS, this.cookieHeader, () =>
        this.gate.admitQueryIdScrape(),
      );
    }
    const cached = await runtimeQueryIds.getQueryId(operationName);
    return cached ?? QUERY_IDS[operationName];
  }

  protected async getQueryIdCandidates(
    operationName: OperationName,
    fallbacks: readonly string[],
  ): Promise<string[]> {
    return queryIdCandidates(await this.getQueryId(operationName), fallbacks);
  }

  /** Whether the gate lets the client scrape query IDs with the account's cookies. */
  private async queryIdScrapeAdmitted(): Promise<boolean> {
    try {
      await this.gate.admitQueryIdScrape();
      return true;
    } catch {
      return false;
    }
  }

  protected async refreshQueryIds(): Promise<void> {
    if (process.env.NODE_ENV === "test" || !(await this.queryIdScrapeAdmitted())) {
      return;
    }
    try {
      await runtimeQueryIds.refresh(TARGET_QUERY_ID_OPERATIONS, {
        force: true,
        cookieHeader: this.cookieHeader,
      });
    } catch {
      // ignore refresh failures; callers will fall back to baked-in IDs
    }
  }

  /**
   * Run `attempt`; when `hit404` says its result met a 404, refresh the query
   * IDs once and run it again. `refreshed` tells which attempt `result` is.
   */
  protected async withRefreshedQueryIdsOn404<T>(
    attempt: () => Promise<T>,
    hit404: (result: T) => boolean,
  ): Promise<{ result: T; refreshed: boolean }> {
    const firstAttempt = await attempt();
    if (!hit404(firstAttempt)) {
      return { result: firstAttempt, refreshed: false };
    }
    await this.refreshQueryIds();
    const secondAttempt = await attempt();
    return { result: secondAttempt, refreshed: true };
  }

  /**
   * POST a mutation that has one query ID: to its operation URL, there again
   * with a refreshed query ID when that answers 404, and to the generic GraphQL
   * URL with the same body when the refreshed ID answers 404 too. Returns the
   * last response.
   */
  protected async postGraphqlMutation(
    operationName: OperationName,
    buildBody: (queryId: string) => string,
    buildHeaders: () => Record<string, string>,
  ): Promise<Response> {
    const { result } = await this.withRefreshedQueryIdsOn404(
      async () => {
        const queryId = await this.getQueryId(operationName);
        const body = buildBody(queryId);
        const response = await this.fetchWithTimeout(
          `${TWITTER_API_BASE}/${queryId}/${operationName}`,
          { method: "POST", headers: buildHeaders(), body },
        );
        return { response, body };
      },
      ({ response }) => response.status === 404,
    );
    if (result.response.status !== 404) {
      return result.response;
    }
    return this.fetchWithTimeout(TWITTER_GRAPHQL_POST_URL, {
      method: "POST",
      headers: buildHeaders(),
      body: result.body,
    });
  }

  /**
   * Self-heal X GraphQL error 336 ("features cannot be null"): when the API
   * requires feature flags the client omitted, persist them via
   * `addFeatureOverrides` and retry (max 2 heal retries).
   *
   * The attempt closure MUST rebuild its `features` object on each call
   * (e.g. via `applyFeatureOverrides` / `build*Features`) so healed overrides
   * take effect.
   */
  protected async withFeatureHeal<T extends { success: boolean; error?: string }>(
    setName: string,
    attempt: () => Promise<T>,
  ): Promise<T> {
    const addedFlags = new Set<string>();
    let result = await attempt();
    let heals = 0;

    while (!result.success && heals < 2) {
      const missing = parseMissingFeatureFlags(result.error ?? "");
      if (!missing) {
        break;
      }

      const newFlags = missing.filter((flag) => !addedFlags.has(flag));
      if (newFlags.length === 0) {
        break;
      }

      const overrides: Record<string, boolean> = {};
      for (const flag of newFlags) {
        overrides[flag] = true;
        addedFlags.add(flag);
      }

      try {
        await addFeatureOverrides(setName, overrides);
      } catch {
        break;
      }

      heals += 1;
      result = await attempt();
    }

    return result;
  }

  protected async getTweetDetailQueryIds(): Promise<string[]> {
    return this.getQueryIdCandidates("TweetDetail", [
      "97JF30KziU00483E_8elBA",
      "aFvUsJm2c-oDkJV75blV6g",
    ]);
  }

  protected async getSearchTimelineQueryIds(): Promise<string[]> {
    return this.getQueryIdCandidates("SearchTimeline", [
      "M1jEez78PEfVfbQLvlWMvQ",
      "5h0kNbk3ii97rmfY6CdgAA",
      "Tp1sewRU1AsZpBWhqCZicQ",
    ]);
  }

  /**
   * Every Twitter request goes through here, and so through the client's gate, which refuses it
   * while the account is halted, records it before it is sent and archives the response as it
   * returns.
   */
  protected async fetchWithTimeout(url: string, init: RequestInit): Promise<Response> {
    return this.gate.request(url, init, (gatedUrl, gatedInit) =>
      this.fetchOnce(gatedUrl, gatedInit),
    );
  }

  /** Sends one request. With a timeout set, the response's body has arrived whole within it. */
  private async fetchOnce(url: string, init: RequestInit): Promise<Response> {
    const send = this.fetchImpl ?? fetch;
    if (!this.timeoutMs || this.timeoutMs <= 0) {
      return send(url, init);
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const signal = init.signal
        ? AbortSignal.any([init.signal, controller.signal])
        : controller.signal;
      const response = await send(url, { ...init, signal });
      // The timer must be cleared before a caller has the response: an abort breaks even a body
      // that has arrived, where nothing has read it yet.
      await response.clone().arrayBuffer();
      return response;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  protected getHeaders(): Record<string, string> {
    return this.getJsonHeaders();
  }

  protected createTransactionId(): string {
    return randomBytes(16).toString("hex");
  }

  protected getBaseHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      accept: "*/*",
      "accept-language": "en-US,en;q=0.9",
      authorization:
        "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
      "x-csrf-token": this.ct0,
      "x-twitter-auth-type": "OAuth2Session",
      "x-twitter-active-user": "yes",
      "x-twitter-client-language": "en",
      "x-client-uuid": this.clientUuid,
      "x-twitter-client-deviceid": this.clientDeviceId,
      "x-client-transaction-id": this.createTransactionId(),
      cookie: this.cookieHeader,
      "user-agent": this.userAgent,
      origin: "https://x.com",
      referer: "https://x.com/",
    };

    if (this.clientUserId) {
      headers["x-twitter-client-user-id"] = this.clientUserId;
    }

    return headers;
  }

  protected getJsonHeaders(): Record<string, string> {
    return {
      ...this.getBaseHeaders(),
      "content-type": "application/json",
    };
  }

  protected getUploadHeaders(): Record<string, string> {
    // Note: do not set content-type; URLSearchParams/FormData need to set it (incl boundary) themselves.
    return this.getBaseHeaders();
  }

  protected async ensureClientUserId(): Promise<void> {
    if (process.env.NODE_ENV === "test") {
      return;
    }
    if (this.clientUserId) {
      return;
    }
    const result = await this.getCurrentUser();
    if (result.success && result.user?.id) {
      this.clientUserId = result.user.id;
    }
  }
}
