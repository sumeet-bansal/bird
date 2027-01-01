/**
 * grok.com, where X keeps the chats an account has with Grok. Two reads, with the temporary key X
 * gives a signed-in account (`getGrokKey`) and nothing else of the account: no Twitter cookie, no
 * bearer token. Twitter's halt, archive and request record have no part in what happens here.
 */

const GROK_CHATS_URL = "https://grok.com/rest/app-chat/conversations";
/** The page size X's own web app asks for. */
const LIST_PAGE_SIZE = "60";
const ANSWER_TIMEOUT_MS = 30 * 1000;

/** An answer's status and body; no status when none came. */
export type GrokAnswer = { status: number; body: string } | { status: undefined };

export interface GrokReader {
  /** One page of the account's chats, the most recently changed first. */
  listPage(pageToken?: string): Promise<GrokAnswer>;
  /** One chat's messages. */
  chat(conversationId: string): Promise<GrokAnswer>;
}

export class GrokCom implements GrokReader {
  /** A private field, which printing or serializing the client doesn't show. */
  readonly #key: string;

  constructor(
    key: string,
    private readonly send: typeof fetch = fetch,
  ) {
    this.#key = key;
  }

  listPage(pageToken?: string): Promise<GrokAnswer> {
    const query = new URLSearchParams({
      pageSize: LIST_PAGE_SIZE,
      ...(pageToken === undefined ? {} : { pageToken }),
    });
    return this.get(`${GROK_CHATS_URL}?${query.toString()}`);
  }

  chat(conversationId: string): Promise<GrokAnswer> {
    return this.get(`${GROK_CHATS_URL}/${encodeURIComponent(conversationId)}/responses`);
  }

  private async get(url: string): Promise<GrokAnswer> {
    try {
      const response = await this.send(url, {
        method: "GET",
        headers: {
          accept: "application/json",
          "user-agent": "bird",
          "x-xai-request-id": crypto.randomUUID(),
          "x-xai-token-auth": "x-user",
          authorization: `Bearer ${this.#key}`,
        },
        credentials: "omit",
        // Following a redirect would send the key wherever it points.
        redirect: "manual",
        signal: AbortSignal.timeout(ANSWER_TIMEOUT_MS),
      });
      // A body that breaks off leaves the status standing: a refusal has to be known as one.
      const body = await response.text().catch(() => "");
      // Bodies are stored, so one that repeats the key is dropped.
      return { status: response.status, body: body.includes(this.#key) ? "" : body };
    } catch {
      // The error stays here: one about a header can quote the key.
      return { status: undefined };
    }
  }
}
