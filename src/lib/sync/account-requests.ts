import { countBy, minBy, sum } from "es-toolkit";
import { listArchiveDay } from "../response-archive.js";
import type { StorePaths } from "../store/location.js";
import { readRequestDay } from "../store/request-record.js";
import { DAY_MS, type RequestRecord, requestsInWindow } from "./state.js";

/**
 * How many logged-in requests every bird command together sent in the last 24 hours, from the
 * store's request record. Sync's own are in it too, and are told apart by sync's state.
 */

/** The embed endpoint takes no credentials, so its responses aren't the account's requests. */
const EMBED_OPERATION = "tweet-result";

export type AccountRequests = {
  total: number;
  /** What commands other than sync sent, by operation. */
  others: Record<string, number>;
};

export function accountRequests(
  paths: StorePaths,
  requests: readonly RequestRecord[],
  now: Date,
): AccountRequests {
  const from = now.getTime() - DAY_MS;
  const days = [new Date(from), now];
  const own = requestsInWindow(requests, now);
  const recorded = days.flatMap((day) => readRequestDay(paths.requests, day));
  const began = minBy(recorded, ({ at }) => at?.getTime() ?? Infinity)?.at?.getTime() ?? Infinity;
  const counted = countBy(
    [
      ...recorded.filter(({ at }) => at === undefined || at.getTime() > from),
      ...(began > from ? archivedBefore(began, { paths, days, from, own }) : []),
    ],
    ({ operation }) => operation,
  );
  const ownRecorded = countBy(
    own.filter(({ at }) => Date.parse(at) >= began),
    ({ operation }) => operation,
  );
  const others = Object.fromEntries(
    Object.entries(counted)
      .map(([operation, count]) => [operation, count - (ownRecorded[operation] ?? 0)] as const)
      .filter(([, count]) => count > 0),
  );
  return { total: own.length + sum(Object.values(others)), others };
}

/**
 * The window's requests from before the record began, as far as the archive shows them: one per
 * response of a command other than sync. A store whose record began within the last 24 hours has
 * these alone for the hours before. Once the record is a day old they are in it, and this finds
 * nothing.
 */
function archivedBefore(
  began: number,
  window: {
    paths: StorePaths;
    days: readonly Date[];
    from: number;
    own: readonly RequestRecord[];
  },
): Array<{ operation: string }> {
  const ownIds = new Set(window.own.map(({ id }) => id));
  return window.days
    .flatMap((day) => listArchiveDay(window.paths.archive, day))
    .filter(
      ({ at, id, operation }) =>
        at.getTime() > window.from &&
        at.getTime() < began &&
        operation !== EMBED_OPERATION &&
        !ownIds.has(id),
    );
}
