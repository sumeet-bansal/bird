import { z } from "zod";
import { validate } from "./decode.js";
import { GROK_KEY_OPERATION } from "./response-archive.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";

/** X's web app asks for this query by a fixed id, which its query-ID discovery doesn't list. */
const GROK_KEY_QUERY_ID = "DIW0leeI6-dvMzdOMJki4w";

const GrokKeyResponseSchema = z.looseObject({
  data: z.looseObject({
    grok_account_jwt: z.looseObject({
      token: z.string().min(1),
      /** Stored, so nothing that could be the key passes: a key has dots in it. */
      grok_user_id: z.union([z.string().regex(/^[\w-]{1,64}$/), z.int()]),
    }),
  }),
});

/**
 * X's answer to the request for a key: the key, good for about an hour, and the Grok account it
 * opens; or the HTTP status of an answer without one, and nothing else of that answer.
 */
type GrokKeyAnswer =
  | { success: true; key: string; grokUserId: string }
  | { success: false; status: number };

export interface TwitterClientGrokMethods {
  getGrokKey(): Promise<GrokKeyAnswer>;
}

export function withGrok<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientGrokMethods> {
  abstract class TwitterClientGrok extends Base {
    /**
     * Asks X for a temporary key to the account's chats on grok.com, in one request that is never
     * retried. Throws only when no answer came. The caller keeps the key in memory.
     */
    async getGrokKey(): Promise<GrokKeyAnswer> {
      const response = await this.fetchWithTimeout(
        `${TWITTER_API_BASE}/${GROK_KEY_QUERY_ID}/${GROK_KEY_OPERATION}?variables=%7B%7D`,
        { method: "GET", headers: { ...this.getHeaders(), referer: "https://x.com/i/grok" } },
      );
      const { status } = response;
      const body: unknown = await response.json().catch(() => undefined);
      const answer = validate(GrokKeyResponseSchema, body);
      if (!response.ok || !answer.success) {
        return { success: false, status };
      }
      const { token, grok_user_id: grokUserId } = answer.data.data.grok_account_jwt;
      return { success: true, key: token, grokUserId: String(grokUserId) };
    }
  }

  return TwitterClientGrok;
}
