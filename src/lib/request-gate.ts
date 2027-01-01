import { accountPageEvidence, isAccountCheckFallback, type PageResponse } from "./account-check.js";
import {
  describeHaltEnd,
  type Halt,
  haltEvidence,
  HaltReason,
  readHalt,
  refuseIfHalted,
  setHalt,
} from "./halt.js";
import {
  archiveEntryOf,
  GROK_KEY_OPERATION,
  isArchived,
  operationOf,
  writeArchiveEntry,
} from "./response-archive.js";
import { archiveDirFor, storeDir, storePaths } from "./store/location.js";
import { recordRequest } from "./store/request-record.js";

export type Send = (url: string, init: RequestInit) => Promise<Response>;

/** The operation a query-ID scrape is recorded as; its page has no operation name of its own. */
export const QUERY_ID_SCRAPE = "QueryIds";

/**
 * What stands between a `TwitterClient` and the network. Every request the client makes with the
 * account's cookies passes through `request`, which may refuse it by throwing before `send` runs,
 * and sees the response before the client does.
 */
export interface RequestGate {
  request(url: string, init: RequestInit, send: Send): Promise<Response>;
  /**
   * Called just before query IDs are scraped with the account's cookies, which is a logged-in
   * request made outside `request`, and counts it as sent. Throws to refuse it; the client then
   * reads with the IDs it has.
   */
  admitQueryIdScrape(): Promise<void>;
}

/**
 * Sets the halt when a response carries halt evidence, and returns the one then in force: an
 * earlier one may stand. A rejected session is believed from any URL but the account lookup's
 * fallbacks: when the session is truly rejected, the pinned account check in the same lookup says
 * so too.
 */
export function haltOnEvidence(
  root: string,
  url: string,
  response: PageResponse,
  body: string,
  at: Date,
): Halt | undefined {
  const believesRejection = !isAccountCheckFallback(url);
  const evidence = haltEvidence(body, believesRejection) ?? accountPageEvidence(url, response);
  if (!evidence || (evidence.reason === HaltReason.Auth && !believesRejection)) {
    return undefined;
  }
  const operation = operationOf(url);
  const found: Halt = {
    since: at.toISOString(),
    reason: evidence.reason,
    status: response.status,
    operation,
    // The halt is a file and is printed; no word of an answer that may hold a key goes there.
    detail: operation === GROK_KEY_OPERATION ? "" : evidence.detail,
  };
  setHalt(root, found);
  return readHalt(root) ?? found;
}

/**
 * Records a request about to be sent. Throws when it can't be, and the request then isn't sent:
 * sync holds the whole account to a limit, which a request missing from the record would pass
 * unseen.
 */
export function recordOrRefuse(root: string, operation: string, at: Date): void {
  try {
    recordRequest(storePaths(root).requests, operation, at);
  } catch (error) {
    throw new Error(
      `bird: request not sent, because it can't be recorded in the store: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Archives a response where this process keeps them. A failed save warns and fails nothing. */
export function archiveOrWarn(
  root: string,
  url: string,
  init: RequestInit,
  response: Response,
  body: string,
  at: Date,
): void {
  if (!isArchived(url)) {
    return;
  }
  try {
    writeArchiveEntry(archiveDirFor(root), archiveEntryOf(url, init, response, body, at));
  } catch (error) {
    console.error(`bird: response not archived: ${String(error)}`);
  }
}

/** Says on stderr that a response just halted the account. */
export function announceHalt(halt: Halt): void {
  console.error(`bird: halted every logged-in request (${halt.reason}). ${describeHaltEnd(halt)}`);
}

/**
 * The gate of every command but `sync`: refuses a request while the halt is in force or when it
 * can't be recorded, archives the response, and sets the halt when the response shows a lock or a
 * rejected session. Archiving is best-effort here: a failed save warns and never fails the read
 * that caused it. A process without a store (a test) passes requests straight through.
 */
export const accountGate: RequestGate = {
  async request(url, init, send) {
    const root = storeDir();
    if (!root) {
      return send(url, init);
    }
    refuseIfHalted(root);
    recordOrRefuse(root, operationOf(url), new Date());
    const response = await send(url, init);
    const at = new Date();
    const body = await response
      .clone()
      .text()
      .catch(() => undefined);
    if (body === undefined) {
      return response;
    }
    const halt = haltOnEvidence(root, url, response, body, at);
    if (halt) {
      announceHalt(halt);
    }
    archiveOrWarn(root, url, init, response, body, at);
    return response;
  },

  async admitQueryIdScrape() {
    const root = storeDir();
    if (root) {
      refuseIfHalted(root);
      recordOrRefuse(root, QUERY_ID_SCRAPE, new Date());
    }
  },
};
