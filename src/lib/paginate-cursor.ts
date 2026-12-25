import { uniqBy } from "es-toolkit";

/**
 * `items` followed by each item of `page` whose key `items` and the earlier page items don't
 * already hold, in order, capped at `limit` items.
 */
export function appendUnique<T>(
  items: readonly T[],
  page: readonly T[],
  getKey: (item: T) => string,
  limit = Number.POSITIVE_INFINITY,
): T[] {
  return uniqBy([...items, ...page], getKey).slice(0, limit);
}

export type CursorPage<T> =
  | {
      success: true;
      items: T[];
      cursor?: string;
    }
  | {
      success: false;
      error: string;
    };

export type CursorPaginationResult<T> =
  | {
      success: true;
      items: T[];
      nextCursor?: string;
    }
  | {
      success: false;
      error: string;
      items?: T[];
      nextCursor?: string;
    };

export async function paginateCursor<T>(opts: {
  cursor?: string;
  maxPages?: number;
  pageDelayMs?: number;
  sleep: (ms: number) => Promise<void>;
  getKey: (item: T) => string;
  fetchPage: (cursor?: string) => Promise<CursorPage<T>>;
}): Promise<CursorPaginationResult<T>> {
  const { maxPages, pageDelayMs = 1000 } = opts;
  let items: T[] = [];
  let cursor: string | undefined = opts.cursor;
  let pagesFetched = 0;

  while (true) {
    if (pagesFetched > 0 && pageDelayMs > 0) {
      await opts.sleep(pageDelayMs);
    }

    const page = await opts.fetchPage(cursor);
    if (!page.success) {
      if (items.length > 0) {
        return { success: false, error: page.error, items, nextCursor: cursor };
      }
      return page;
    }
    pagesFetched += 1;

    items = appendUnique(items, page.items, opts.getKey);

    const pageCursor = page.cursor;
    if (!pageCursor || pageCursor === cursor) {
      return { success: true, items, nextCursor: undefined };
    }

    if (maxPages !== undefined && pagesFetched >= maxPages) {
      return { success: true, items, nextCursor: pageCursor };
    }

    cursor = pageCursor;
  }
}
