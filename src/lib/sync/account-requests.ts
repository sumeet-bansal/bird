import { countBy, sum } from "es-toolkit";
import { listArchiveDay } from "../response-archive.js";
import { DAY_MS, type RequestRecord, requestsInWindow } from "./state.js";

/**
 * How many logged-in requests every bird command together made in the last 24 hours. Sync's own
 * are the ones it recorded; the rest are counted from the archive's file names, one per response.
 * A command's request that got no answer, or whose answer bird doesn't archive (a direct message,
 * an account page), isn't in that count.
 */

/** The embed endpoint takes no credentials, so its responses aren't the account's requests. */
const EMBED_OPERATION = "tweet-result";

export type AccountRequests = {
  total: number;
  /** What commands other than sync fetched, by operation. */
  others: Record<string, number>;
};

export function accountRequests(
  archive: string,
  requests: readonly RequestRecord[],
  now: Date,
): AccountRequests {
  const own = requestsInWindow(requests, now);
  const keyOf = (request: { operation: string; id: string }): string =>
    `${request.operation}-${request.id}`;
  const ownKeys = new Set(own.map(keyOf));
  const from = now.getTime() - DAY_MS;
  const others = countBy(
    [new Date(from), now]
      .flatMap((day) => listArchiveDay(archive, day))
      .filter(
        (record) =>
          record.at.getTime() > from &&
          record.operation !== EMBED_OPERATION &&
          !ownKeys.has(keyOf(record)),
      ),
    (record) => record.operation,
  );
  return { total: own.length + sum(Object.values(others)), others };
}
