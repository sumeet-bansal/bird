import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { uniq } from "es-toolkit";
import { z } from "zod";
import { decodeText } from "./decode.js";

const DEFAULT_CACHE_FILENAME = "query-ids-cache.json";
const DEFAULT_TTL_MS: number = 24 * 60 * 60 * 1000;
/** One deadline shared by every fetch of a discovery run; whatever it found by then is kept. */
const DEFAULT_DISCOVERY_DEADLINE_MS = 20_000;
const DEFAULT_FETCH_CONCURRENCY = 12;
const MAX_LAZY_CHUNKS = 600;
/** A refresh lock older than this is presumed abandoned by a process that died holding it. */
const REFRESH_LOCK_MAX_AGE_MS = 2 * 60 * 1000;
/** Waits after the first, second, and every later failed automatic refresh. */
const AUTO_REFRESH_BACKOFF_MS = [1, 6, 24].map((hours) => hours * 60 * 60 * 1000);
const HOUR_MS = 60 * 60 * 1000;

/**
 * The logged-in home page. Logged-out pages serve a different web client whose operations aren't
 * the ones bird calls, so they are only the fallback.
 */
const HOME_PAGE = "https://x.com/home";
const ANONYMOUS_DISCOVERY_PAGES: string[] = [
  "https://x.com/?lang=en",
  "https://x.com/explore",
  "https://x.com/notifications",
  "https://x.com/settings/profile",
];

const BUNDLE_URL_REGEX =
  /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/[A-Za-z0-9.-]+\.js/g;
const QUERY_ID_REGEX = /^[a-zA-Z0-9_-]+$/;
/** The webpack runtime's chunk-name and chunk-hash maps: `({id:"name",…}[e]||e)+"."+({id:"hash",…})[e]+"a.js"`. */
const CHUNK_MAP_REGEX =
  /\(\s*\(?\s*(\{[^{}]*\})\s*\)?\s*\[e\]\s*\|\|\s*e\)\s*\+\s*["']\.\s*["']\s*\+\s*\((\{[^{}]*\})\)\[e\]/g;
const CHUNK_ENTRY_REGEX = /(?:^|[,{}])\s*(\d+)\s*:\s*["']([^"']+)["']/g;
/** Chunks that never hold GraphQL operations. */
const SKIPPED_CHUNK_REGEX = /^(i18n\/|icons|emoji|countries)/i;
/** Chunks scanned first, since they hold most operations. */
const PRIORITY_CHUNK_REGEX = /\/(?:bundle\.|shared~|loader\.|ondemand\.)/;
const CHUNK_BASE_URL = "https://abs.twimg.com/responsive-web/client-web/";

const OPERATION_PATTERNS = [
  {
    regex:
      /(?<![\w$])[A-Za-z_$][\w$]*\.exports=\{queryId\s*:\s*["']([^"']+)["']\s*,\s*operationName\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 2,
    queryIdGroup: 1,
  },
  {
    regex:
      /(?<![\w$])[A-Za-z_$][\w$]*\.exports=\{operationName\s*:\s*["']([^"']+)["']\s*,\s*queryId\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 2,
  },
  {
    // The gap stays inside one flat object and crosses no other definition, or a name would take
    // its neighbour's ID.
    regex:
      /operationName\s*[:=]\s*["']([^"']+)["']((?:(?!operationName|queryId)[^{}]){0,4000}?)queryId\s*[:=]\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 3,
  },
  {
    regex:
      /queryId\s*[:=]\s*["']([^"']+)["']((?:(?!operationName|queryId)[^{}]){0,4000}?)operationName\s*[:=]\s*["']([^"']+)["']/gs,
    operationGroup: 3,
    queryIdGroup: 1,
  },
] as const;

const HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36",
  Accept: "text/html,application/json;q=0.9,*/*;q=0.8",
  "Accept-Language": "en-US,en;q=0.9",
};

type RuntimeQueryIdSnapshot = {
  fetchedAt: string;
  ttlMs: number;
  ids: Record<string, string>;
  discovery: {
    pages: string[];
    bundles: string[];
    /** The operations the run that wrote this snapshot found; optional in the file. */
    foundOperations?: string[];
  };
};

/**
 * The query-ID cache file. A file missing a field, or with one of the wrong type, is ignored
 * until a refresh that discovers IDs rewrites it. Inside `ids`, `pages`, `bundles`, and
 * `foundOperations`, an entry of the wrong type costs only itself.
 */
const QueryIdCacheFileSchema = z.object({
  fetchedAt: z.string().min(1),
  ttlMs: z.number().refine((ms) => ms !== 0, "ttlMs is zero"),
  ids: z.record(z.string(), z.unknown()),
  discovery: z.object({
    pages: z.array(z.unknown()),
    bundles: z.array(z.unknown()),
    foundOperations: z.array(z.unknown()).optional(),
  }),
});

const CachedQueryIdSchema = z.string().trim().min(1);

/** The automatic-refresh backoff file; an unreadable one means no failures yet. */
const RefreshStateSchema = z.object({
  failures: z.number().int().min(0).catch(0),
  nextAttemptAt: z.number().catch(0),
});
type RefreshState = z.output<typeof RefreshStateSchema>;

function isString(value: unknown): value is string {
  return typeof value === "string";
}

/** The snapshot a cache file holds; throws `DecodeError` when the file is not a snapshot. */
function decodeSnapshot(raw: string): RuntimeQueryIdSnapshot {
  const file = decodeText(raw, QueryIdCacheFileSchema, "query-ID cache");
  const ids = Object.fromEntries(
    Object.entries(file.ids).flatMap(([operationName, value]) => {
      const queryId = CachedQueryIdSchema.safeParse(value);
      return queryId.success ? [[operationName, queryId.data]] : [];
    }),
  );
  const foundOperations = file.discovery.foundOperations?.filter(isString);
  return {
    fetchedAt: file.fetchedAt,
    ttlMs: file.ttlMs,
    ids,
    discovery: {
      pages: file.discovery.pages.filter(isString),
      bundles: file.discovery.bundles.filter(isString),
      ...(foundOperations ? { foundOperations } : {}),
    },
  };
}

type RuntimeQueryIdSnapshotInfo = {
  snapshot: RuntimeQueryIdSnapshot;
  cachePath: string;
  ageMs: number;
  isFresh: boolean;
};

export type RuntimeQueryIdsOptions = {
  cachePath?: string;
  ttlMs?: number;
  fetchImpl?: typeof fetch;
  now?: () => number;
  discoveryDeadlineMs?: number;
};

type RefreshOptions = {
  /** Run discovery even when the snapshot is fresh. */
  force?: boolean;
  /** Credentials for the logged-in home page; without them discovery is anonymous only. */
  cookieHeader?: string;
};

export type RuntimeQueryIdStore = {
  cachePath: string;
  ttlMs: number;
  getSnapshotInfo: () => Promise<RuntimeQueryIdSnapshotInfo | null>;
  getQueryId: (operationName: string) => Promise<string | null>;
  /**
   * Discovers `operationNames` and merges what it finds over the cache file. Returns the
   * snapshot after the run, and `found`, the operations this run discovered (empty when it ran
   * none or found none, which leaves the file untouched). Throws when no page yielded a bundle
   * URL.
   */
  refresh: (
    operationNames: string[],
    opts?: RefreshOptions,
  ) => Promise<{ info: RuntimeQueryIdSnapshotInfo | null; found: string[] }>;
  /**
   * One refresh of a missing or stale cache, shared across processes: a lock file lets one bird
   * process run it while the others carry on with what they have, and failed runs back off
   * 1h, 6h, then 24h. `admit` is called once the refresh is certain to run, just before it; when
   * it throws, the refresh doesn't run and counts as no failure. Never throws.
   * `BIRD_QUERY_IDS_AUTO_REFRESH=0` turns it off.
   */
  refreshIfStale: (
    operationNames: string[],
    cookieHeader: string,
    admit: () => Promise<void>,
  ) => Promise<void>;
  clearMemory: () => void;
};

export type DiscoveredQueryId = { queryId: string; bundle: string };

async function fetchText(
  fetchImpl: typeof fetch,
  url: string,
  init: { signal: AbortSignal; cookieHeader?: string },
): Promise<string> {
  // The cookie goes only to the home page, and no redirect is followed with it.
  const response = await fetchImpl(url, {
    headers: init.cookieHeader ? { ...HEADERS, cookie: init.cookieHeader } : HEADERS,
    signal: init.signal,
    ...(init.cookieHeader ? { redirect: "manual" } : {}),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => "");
    throw new Error(`HTTP ${response.status} for ${url}: ${body.slice(0, 120)}`);
  }
  return response.text();
}

function resolveDefaultCachePath(): string {
  const override = process.env["BIRD_QUERY_IDS_CACHE"];
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(homedir(), ".config", "bird", DEFAULT_CACHE_FILENAME);
}

async function readSnapshotFromDisk(cachePath: string): Promise<RuntimeQueryIdSnapshot | null> {
  try {
    const raw = await readFile(cachePath, "utf8");
    return decodeSnapshot(raw);
  } catch {
    return null;
  }
}

/**
 * The snapshot to merge a refresh over. Unlike `readSnapshotFromDisk`, an I/O error other than a
 * missing file throws, so a refresh never overwrites a cache it couldn't read; a file that isn't a
 * snapshot is ignored, as everywhere else.
 */
async function readSnapshotForMerge(cachePath: string): Promise<RuntimeQueryIdSnapshot | null> {
  let raw: string;
  try {
    raw = await readFile(cachePath, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  try {
    return decodeSnapshot(raw);
  } catch {
    return null;
  }
}

/** Writes through a temp file and a rename, so a concurrent reader never sees a partial file. */
async function writeFileAtomic(filePath: string, contents: string): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(filePath), { recursive: true });
  try {
    await writeFile(tempPath, contents, "utf8");
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => undefined);
    throw error;
  }
}

function bundleLabel(url: string): string {
  return url.split("/").at(-1) ?? url;
}

/** Vendor bundles hold no operations, so they go last. */
function vendorLast(urls: string[]): string[] {
  return urls.toSorted((a, b) => Number(a.includes("vendor.")) - Number(b.includes("vendor.")));
}

function parseChunkMap(source: string): Map<string, string> {
  return new Map(
    Array.from(source.matchAll(CHUNK_ENTRY_REGEX)).flatMap((entry) =>
      entry[1] && entry[2] ? [[entry[1], entry[2]] as const] : [],
    ),
  );
}

/**
 * The lazy chunks the logged-in page's webpack runtime can load, priority chunks first. Some
 * operations (Bookmarks, HomeTimeline, the List ones) live only in lazy chunks. A chunk without a
 * name entry is named by its id.
 */
export function parseLazyChunkUrls(html: string): string[] {
  const urls = Array.from(html.matchAll(CHUNK_MAP_REGEX)).flatMap((match) => {
    if (!match[1] || !match[2]) {
      return [];
    }
    const names = parseChunkMap(match[1]);
    return Array.from(parseChunkMap(match[2])).flatMap(([id, hash]) => {
      const name = names.get(id) ?? id;
      return SKIPPED_CHUNK_REGEX.test(name) ? [] : [`${CHUNK_BASE_URL}${name}.${hash}a.js`];
    });
  });
  const isOrdinary = (url: string) => Number(!PRIORITY_CHUNK_REGEX.test(url));
  return uniq(urls)
    .toSorted((a, b) => isOrdinary(a) - isOrdinary(b))
    .slice(0, MAX_LAZY_CHUNKS);
}

type BundleSource = { pages: string[]; bundles: string[] };

async function discoverBundles(
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  cookieHeader: string | undefined,
): Promise<BundleSource> {
  if (cookieHeader) {
    try {
      const html = await fetchText(fetchImpl, HOME_PAGE, { signal, cookieHeader });
      const bundles = uniq(Array.from(html.matchAll(BUNDLE_URL_REGEX), (match) => match[0]));
      if (bundles.length > 0) {
        return {
          pages: [HOME_PAGE],
          bundles: uniq([...vendorLast(bundles), ...parseLazyChunkUrls(html)]),
        };
      }
    } catch {
      // fall back to the anonymous pages
    }
  }
  // Pages are fetched one at a time; a page that fails contributes nothing.
  let bundles: string[] = [];
  for (const page of ANONYMOUS_DISCOVERY_PAGES) {
    if (signal.aborted) {
      break;
    }
    try {
      const html = await fetchText(fetchImpl, page, { signal });
      bundles = [...bundles, ...Array.from(html.matchAll(BUNDLE_URL_REGEX), (match) => match[0])];
    } catch {
      // ignore discovery page failures; other pages often work
    }
  }
  const discovered = vendorLast(uniq(bundles));
  if (discovered.length === 0) {
    throw new Error("No client bundles discovered; x.com layout may have changed.");
  }
  return { pages: [...ANONYMOUS_DISCOVERY_PAGES], bundles: discovered };
}

function extractOperations(
  bundleContents: string,
  label: string,
  targets: Set<string>,
  discovered: Map<string, DiscoveredQueryId>,
): void {
  for (const pattern of OPERATION_PATTERNS) {
    pattern.regex.lastIndex = 0;
    while (true) {
      const match = pattern.regex.exec(bundleContents);
      if (match === null) {
        break;
      }
      const operationName = match[pattern.operationGroup];
      const queryId = match[pattern.queryIdGroup];
      if (!operationName || !queryId) {
        continue;
      }
      if (!targets.has(operationName)) {
        continue;
      }
      if (!QUERY_ID_REGEX.test(queryId)) {
        continue;
      }
      if (discovered.has(operationName)) {
        continue;
      }
      discovered.set(operationName, { queryId, bundle: label });
      if (discovered.size === targets.size) {
        return;
      }
    }
  }
}

/**
 * Fetches bundles `concurrency` at a time and extracts operations in list order, so when two
 * bundles define an operation the earlier one wins however the fetches finish.
 */
async function fetchAndExtract(
  fetchImpl: typeof fetch,
  bundleUrls: string[],
  targets: Set<string>,
  signal: AbortSignal,
): Promise<Map<string, DiscoveredQueryId>> {
  const discovered = new Map<string, DiscoveredQueryId>();
  for (let i = 0; i < bundleUrls.length; i += DEFAULT_FETCH_CONCURRENCY) {
    if (signal.aborted) {
      break;
    }
    const chunk = bundleUrls.slice(i, i + DEFAULT_FETCH_CONCURRENCY);
    const contents = await Promise.all(
      chunk.map((url) => fetchText(fetchImpl, url, { signal }).catch(() => null)),
    );
    chunk.forEach((url, index) => {
      const js = contents[index];
      if (js) {
        extractOperations(js, bundleLabel(url), targets, discovered);
      }
    });
    if (discovered.size === targets.size) {
      break;
    }
  }
  return discovered;
}

/**
 * Finds the current query ID of each target operation in the web client's bundles: the
 * logged-in home page's bundles and lazy chunks when `cookieHeader` is given, else (or when that
 * page yields no bundles) the anonymous pages'. Throws when no page yielded a bundle URL; bundles
 * that fail to download only find nothing.
 */
export async function discoverQueryIds(options: {
  targets: string[];
  cookieHeader?: string;
  fetchImpl?: typeof fetch;
  deadlineMs?: number;
}): Promise<BundleSource & { discovered: Map<string, DiscoveredQueryId> }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const signal = AbortSignal.timeout(options.deadlineMs ?? DEFAULT_DISCOVERY_DEADLINE_MS);
  const source = await discoverBundles(fetchImpl, signal, options.cookieHeader);
  const discovered = await fetchAndExtract(
    fetchImpl,
    source.bundles,
    new Set(options.targets),
    signal,
  );
  return { pages: source.pages, bundles: source.bundles.map(bundleLabel), discovered };
}

async function readRefreshState(statePath: string): Promise<RefreshState> {
  try {
    return decodeText(await readFile(statePath, "utf8"), RefreshStateSchema, "refresh state");
  } catch {
    return { failures: 0, nextAttemptAt: 0 };
  }
}

/** The backoff after `failures` consecutive failed automatic refreshes (1 or more). */
function backoffAfter(failures: number): number {
  return AUTO_REFRESH_BACKOFF_MS[Math.min(failures, AUTO_REFRESH_BACKOFF_MS.length) - 1] ?? HOUR_MS;
}

export function createRuntimeQueryIdStore(
  options: RuntimeQueryIdsOptions = {},
): RuntimeQueryIdStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const now = options.now ?? Date.now;
  const cachePath = options.cachePath ? path.resolve(options.cachePath) : resolveDefaultCachePath();
  const sidecarBase = cachePath.replace(/\.json$/i, "");
  const lockPath = `${sidecarBase}.refresh-lock`;
  const statePath = `${sidecarBase}.refresh-state.json`;

  let memorySnapshot: RuntimeQueryIdSnapshot | null = null;
  let loadOnce: Promise<RuntimeQueryIdSnapshot | null> | null = null;
  let refreshInFlight: ReturnType<RuntimeQueryIdStore["refresh"]> | null = null;
  // Each process checks for a stale cache at most once an hour, whatever the backoff file says.
  let lastAutoCheckAt: number | null = null;

  const loadSnapshot = async (): Promise<RuntimeQueryIdSnapshot | null> => {
    if (memorySnapshot) {
      return memorySnapshot;
    }
    if (!loadOnce) {
      loadOnce = (async () => {
        const fromDisk = await readSnapshotFromDisk(cachePath);
        memorySnapshot = fromDisk;
        return fromDisk;
      })();
    }
    return loadOnce;
  };

  const describe = (snapshot: RuntimeQueryIdSnapshot): RuntimeQueryIdSnapshotInfo => {
    const fetchedAtMs = new Date(snapshot.fetchedAt).getTime();
    const ageMs = Number.isFinite(fetchedAtMs)
      ? Math.max(0, now() - fetchedAtMs)
      : Number.POSITIVE_INFINITY;
    const effectiveTtl = Number.isFinite(snapshot.ttlMs) ? snapshot.ttlMs : ttlMs;
    return { snapshot, cachePath, ageMs, isFresh: ageMs <= effectiveTtl };
  };

  const getSnapshotInfo = async (): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    const snapshot = await loadSnapshot();
    return snapshot ? describe(snapshot) : null;
  };

  /** Re-reads the file another process may have rewritten, and adopts it. */
  const reloadFromDisk = async (): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    const fromDisk = await readSnapshotFromDisk(cachePath);
    memorySnapshot = fromDisk;
    loadOnce = Promise.resolve(fromDisk);
    return fromDisk ? describe(fromDisk) : null;
  };

  const getQueryId = async (operationName: string): Promise<string | null> => {
    const info = await getSnapshotInfo();
    if (!info) {
      return null;
    }
    return info.snapshot.ids[operationName] ?? null;
  };

  const refresh: RuntimeQueryIdStore["refresh"] = async (operationNames, opts = {}) => {
    if (refreshInFlight) {
      return refreshInFlight;
    }

    refreshInFlight = (async () => {
      const current = await getSnapshotInfo();
      if (!opts.force && current?.isFresh) {
        return { info: current, found: [] };
      }

      const result = await discoverQueryIds({
        targets: operationNames,
        fetchImpl,
        deadlineMs: options.discoveryDeadlineMs,
        ...(opts.cookieHeader ? { cookieHeader: opts.cookieHeader } : {}),
      });
      if (result.discovered.size === 0) {
        return { info: current, found: [] };
      }

      // Merge over the file as it is now, so a partial run never drops IDs it didn't find.
      const onDisk = await readSnapshotForMerge(cachePath);
      const found = operationNames.filter((name) => result.discovered.has(name));
      const snapshot: RuntimeQueryIdSnapshot = {
        fetchedAt: new Date(now()).toISOString(),
        ttlMs,
        ids: {
          ...onDisk?.ids,
          ...Object.fromEntries(
            found.flatMap((name) => {
              const queryId = result.discovered.get(name)?.queryId;
              return queryId ? [[name, queryId]] : [];
            }),
          ),
        },
        discovery: { pages: result.pages, bundles: result.bundles, foundOperations: found },
      };

      await writeFileAtomic(cachePath, `${JSON.stringify(snapshot, null, 2)}\n`);
      memorySnapshot = snapshot;
      loadOnce = Promise.resolve(snapshot);
      return { info: describe(snapshot), found };
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  };

  /** Claims the cross-process refresh lock, clearing a stale one; null when another holds it. */
  const claimRefreshLock = async (): Promise<Awaited<ReturnType<typeof open>> | null> => {
    await mkdir(path.dirname(lockPath), { recursive: true });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        return await open(lockPath, "wx");
      } catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "EEXIST")) {
          throw error;
        }
        const lockStat = await stat(lockPath).catch(() => null);
        if (lockStat && now() - lockStat.mtimeMs <= REFRESH_LOCK_MAX_AGE_MS) {
          return null;
        }
        await unlink(lockPath).catch(() => undefined);
      }
    }
    return null;
  };

  const refreshIfStale: RuntimeQueryIdStore["refreshIfStale"] = async (
    operationNames,
    cookieHeader,
    admit,
  ) => {
    if (process.env["BIRD_QUERY_IDS_AUTO_REFRESH"] === "0") {
      return;
    }
    if (lastAutoCheckAt !== null && now() - lastAutoCheckAt < HOUR_MS) {
      return;
    }
    lastAutoCheckAt = now();
    try {
      if ((await reloadFromDisk())?.isFresh) {
        return;
      }
      const state = await readRefreshState(statePath);
      if (state.nextAttemptAt > now()) {
        return;
      }
      const lock = await claimRefreshLock();
      if (!lock) {
        return;
      }
      try {
        // Another process may have refreshed, or failed and backed off, between the checks above
        // and claiming the lock.
        if ((await reloadFromDisk())?.isFresh) {
          return;
        }
        const lockedState = await readRefreshState(statePath);
        if (lockedState.nextAttemptAt > now()) {
          return;
        }
        await admit();
        // Record the failure first, so a run that dies midway still backs off.
        const failures = lockedState.failures + 1;
        await writeFileAtomic(
          statePath,
          `${JSON.stringify({ failures, nextAttemptAt: now() + backoffAfter(failures) })}\n`,
        );
        const { found } = await refresh(operationNames, { force: true, cookieHeader });
        if (found.length > 0) {
          await writeFileAtomic(
            statePath,
            `${JSON.stringify({ failures: 0, nextAttemptAt: 0 })}\n`,
          );
        }
      } finally {
        await lock.close();
        await unlink(lockPath).catch(() => undefined);
      }
    } catch {
      // An automatic refresh never fails the caller; it reads with the IDs it has.
    }
  };

  return {
    cachePath,
    ttlMs,
    getSnapshotInfo,
    getQueryId,
    refresh,
    refreshIfStale,
    clearMemory() {
      memorySnapshot = null;
      loadOnce = null;
    },
  };
}

export const runtimeQueryIds = createRuntimeQueryIdStore();
