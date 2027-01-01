import { chunk, uniq } from "es-toolkit";
import { z } from "zod";
import {
  buildTweetDetailPageFeatures,
  buildTweetDetailPageFieldToggles,
} from "./capture-page-requests.js";
import { DecodeError, decodeText, validate } from "./decode.js";
import {
  type GraphqlError,
  GraphqlErrorsEnvelopeSchema,
  GraphqlTweetResultSchema,
} from "./graphql-schemas.js";
import {
  classifyGraphqlErrors,
  classifyHttpFailure,
  classifyMissingTweet,
  ReadFailureKind,
  ReadFailureReason,
  responseMentionsTweet,
  type TweetReadFailure,
} from "./tweet-read-failure.js";
import { applyFeatureOverrides } from "./runtime-features.js";
import { mapTweetResult, unwrapTweetResult } from "./tweet-mapping.js";
import {
  type AbstractConstructor,
  type Mixin,
  truncateErrorBody,
  type TwitterClientBase,
} from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import type { ReadManyResult, TweetData } from "./twitter-client-types.js";

const OPERATION = "TweetResultsByRestIds";
const FEATURE_SET = "tweetResults";

/** The most ids one request has been seen to answer; X's own limit is unknown. */
const READ_MANY_PAGE_SIZE = 100;
const PAGE_DELAY_MS = 1000;

/**
 * A `TweetResultsByRestIds` response: one slot for each id asked, in that order, empty where X has
 * no such tweet. A slot stays unknown so that each is decoded on its own: a malformed tweet costs
 * that tweet, never the page.
 */
export const TweetResultsResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({ tweetResult: z.array(z.unknown()).nullish() })
    .loose()
    .nullish(),
});

const TweetSlotSchema = z.object({ result: GraphqlTweetResultSchema.nullish() }).loose();

type PageAnswer =
  | { success: true; slots: unknown[]; errors: GraphqlError[]; status: number }
  | { success: false; error: string; failure: TweetReadFailure };

type SlotRead = { tweet: TweetData } | { failure: TweetReadFailure };

/** The TweetDetail page's flags, and those X's web app sends with this query besides. */
function buildTweetResultsFeatures(): Record<string, boolean> {
  return applyFeatureOverrides(FEATURE_SET, {
    ...buildTweetDetailPageFeatures(),
    rweb_cashtags_composer_attachment_enabled: false,
    rweb_cashtags_enabled: false,
    rweb_sports_post_context_enabled: false,
    x_elections_post_context_enabled: false,
    rweb_conversational_replies_downvote_enabled: false,
    content_disclosure_indicator_enabled: false,
    content_disclosure_ai_generated_indicator_enabled: false,
    responsive_web_nested_quote_preview_enabled: false,
    responsive_web_made_on_x_label_enabled: false,
  });
}

function failedPage(failure: TweetReadFailure, error = failure.message): PageAnswer {
  return { success: false, error, failure };
}

/** Reads a page's body, which must hold a slot for each of the `asked` ids. */
function readPageBody(body: string, asked: number, status: number): PageAnswer {
  let envelope: z.output<typeof TweetResultsResponseSchema>;
  try {
    envelope = decodeText(body, TweetResultsResponseSchema, OPERATION);
  } catch (error) {
    if (error instanceof DecodeError) {
      return failedPage({ kind: ReadFailureKind.Parse, status, message: error.message });
    }
    throw error;
  }
  const errors = envelope.errors ?? [];
  const slots = envelope.data?.tweetResult;
  if (!slots && errors.length > 0) {
    return failedPage(classifyGraphqlErrors(errors, status));
  }
  // A slot says nothing of which id it answers, so with a slot missing none can be trusted.
  if (slots?.length !== asked) {
    const message = `${OPERATION}: asked for ${asked} tweets, got ${slots?.length ?? 0} answers`;
    return failedPage({ kind: ReadFailureKind.Parse, status, message });
  }
  return { success: true, slots, errors, status };
}

export interface TwitterClientReadManyMethods {
  /**
   * Reads many tweets, one request for each `READ_MANY_PAGE_SIZE` ids. Tweets and failures each
   * keep the order asked, and a repeated id is read once. A request that fails ends the read: the
   * ids it asked for, and those not asked yet, all carry its failure.
   */
  getTweets(
    tweetIds: readonly string[],
    options?: { includeRaw?: boolean },
  ): Promise<ReadManyResult>;
}

export function withReadMany<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientReadManyMethods> {
  abstract class TwitterClientReadMany extends Base {
    private async requestTweetResults(tweetIds: string[]): Promise<PageAnswer> {
      const params = new URLSearchParams({
        variables: JSON.stringify({
          tweetIds,
          includePromotedContent: true,
          withBirdwatchNotes: true,
          withVoice: true,
          withCommunity: true,
        }),
        features: JSON.stringify(buildTweetResultsFeatures()),
        fieldToggles: JSON.stringify(buildTweetDetailPageFieldToggles()),
      });
      const queryId = await this.getQueryId(OPERATION);
      let status: number;
      let ok: boolean;
      let body: string;
      try {
        const response = await this.fetchWithTimeout(
          `${TWITTER_API_BASE}/${queryId}/${OPERATION}?${params.toString()}`,
          { method: "GET", headers: this.getHeaders() },
        );
        ({ status, ok } = response);
        body = await response.text();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return failedPage({
          kind: ReadFailureKind.Transient,
          reason: ReadFailureReason.Network,
          message,
        });
      }
      return ok
        ? readPageBody(body, tweetIds.length, status)
        : failedPage(
            classifyHttpFailure(status, body),
            `HTTP ${status}: ${truncateErrorBody(body)}`,
          );
    }

    private async readPage(tweetIds: string[]): Promise<PageAnswer> {
      const { result } = await this.withRefreshedQueryIdsOn404(
        () => this.withFeatureHeal(FEATURE_SET, () => this.requestTweetResults(tweetIds)),
        (answer) => !answer.success && answer.failure.reason === ReadFailureReason.QueryIdNotFound,
      );
      return result;
    }

    private readSlot(
      tweetId: string,
      slot: unknown,
      page: { slots: unknown[]; errors: GraphqlError[]; status: number },
      includeRaw: boolean,
    ): SlotRead {
      const { errors, status } = page;
      const decoded = validate(TweetSlotSchema, slot);
      const result = decoded.success ? unwrapTweetResult(decoded.data.result) : undefined;
      const answersAnother = typeof result?.rest_id === "string" && result.rest_id !== tweetId;
      if (!decoded.success || answersAnother) {
        const message = "Tweet in response could not be parsed";
        return { failure: { kind: ReadFailureKind.Parse, status, message } };
      }
      const tweet = mapTweetResult(result, { quoteDepth: this.quoteDepth, includeRaw });
      return tweet
        ? { tweet }
        : {
            failure: classifyMissingTweet({
              result,
              // X answers `{}` for a tweet it has none of; any other shape is not that answer.
              emptySlot: Object.keys(decoded.data).length === 0,
              mentionedElsewhere: !result && responseMentionsTweet(page.slots, tweetId),
              errors,
              status,
            }),
          };
    }

    async getTweets(
      tweetIds: readonly string[],
      options: { includeRaw?: boolean } = {},
    ): Promise<ReadManyResult> {
      const { includeRaw = false } = options;
      const read: ReadManyResult = { tweets: [], failures: [] };
      const pages = chunk(uniq(tweetIds), READ_MANY_PAGE_SIZE);
      for (const [index, ids] of pages.entries()) {
        if (index > 0) {
          await this.sleep(PAGE_DELAY_MS);
        }
        const page = await this.readPage(ids);
        if (!page.success) {
          const unread = pages.slice(index).flat();
          read.failures.push(...unread.map((id) => ({ id, ...page.failure })));
          break;
        }
        for (const [position, id] of ids.entries()) {
          const slot = this.readSlot(id, page.slots[position], page, includeRaw);
          if ("tweet" in slot) {
            read.tweets.push(slot.tweet);
          } else {
            read.failures.push({ id, ...slot.failure });
          }
        }
      }
      return read;
    }
  }

  return TwitterClientReadMany;
}
