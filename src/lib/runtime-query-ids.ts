import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { uniq } from "es-toolkit";
import { z } from "zod";
import { decodeText } from "./decode.js";

const DEFAULT_CACHE_FILENAME = "query-ids-cache.json";
const DEFAULT_TTL_MS: number = 24 * 60 * 60 * 1000;

const DISCOVERY_PAGES: string[] = [
  "https://x.com/?lang=en",
  "https://x.com/explore",
  "https://x.com/notifications",
  "https://x.com/settings/profile",
];

const BUNDLE_URL_REGEX =
  /https:\/\/abs\.twimg\.com\/responsive-web\/client-web(?:-legacy)?\/[A-Za-z0-9.-]+\.js/g;
const QUERY_ID_REGEX = /^[a-zA-Z0-9_-]+$/;

const OPERATION_PATTERNS = [
  {
    regex:
      /e\.exports=\{queryId\s*:\s*["']([^"']+)["']\s*,\s*operationName\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 2,
    queryIdGroup: 1,
  },
  {
    regex:
      /e\.exports=\{operationName\s*:\s*["']([^"']+)["']\s*,\s*queryId\s*:\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 2,
  },
  {
    regex: /operationName\s*[:=]\s*["']([^"']+)["'](.{0,4000}?)queryId\s*[:=]\s*["']([^"']+)["']/gs,
    operationGroup: 1,
    queryIdGroup: 3,
  },
  {
    regex: /queryId\s*[:=]\s*["']([^"']+)["'](.{0,4000}?)operationName\s*[:=]\s*["']([^"']+)["']/gs,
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
  };
};

/**
 * The query-ID cache file. A file missing a field, or with one of the wrong type, is ignored
 * until a refresh that discovers IDs rewrites it. Inside `ids`, `pages`, and `bundles`, an entry of the wrong type
 * costs only itself.
 */
const QueryIdCacheFileSchema = z.object({
  fetchedAt: z.string().min(1),
  ttlMs: z.number().refine((ms) => ms !== 0, "ttlMs is zero"),
  ids: z.record(z.string(), z.unknown()),
  discovery: z.object({
    pages: z.array(z.unknown()),
    bundles: z.array(z.unknown()),
  }),
});

const CachedQueryIdSchema = z.string().trim().min(1);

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
  return {
    fetchedAt: file.fetchedAt,
    ttlMs: file.ttlMs,
    ids,
    discovery: {
      pages: file.discovery.pages.filter(isString),
      bundles: file.discovery.bundles.filter(isString),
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
};

export type RuntimeQueryIdStore = {
  cachePath: string;
  ttlMs: number;
  getSnapshotInfo: () => Promise<RuntimeQueryIdSnapshotInfo | null>;
  getQueryId: (operationName: string) => Promise<string | null>;
  refresh: (
    operationNames: string[],
    opts?: { force?: boolean },
  ) => Promise<RuntimeQueryIdSnapshotInfo | null>;
  clearMemory: () => void;
};

async function fetchText(fetchImpl: typeof fetch, url: string): Promise<string> {
  const response = await fetchImpl(url, { headers: HEADERS });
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

async function writeSnapshotToDisk(
  cachePath: string,
  snapshot: RuntimeQueryIdSnapshot,
): Promise<void> {
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(cachePath, `${JSON.stringify(snapshot, null, 2)}\n`, "utf8");
}

async function discoverBundles(fetchImpl: typeof fetch): Promise<string[]> {
  // Pages are fetched one at a time; a page that fails contributes nothing.
  let bundles: string[] = [];
  for (const page of DISCOVERY_PAGES) {
    try {
      const html = await fetchText(fetchImpl, page);
      bundles = [...bundles, ...Array.from(html.matchAll(BUNDLE_URL_REGEX), (match) => match[0])];
    } catch {
      // ignore discovery page failures; other pages often work
    }
  }
  const discovered = uniq(bundles);
  if (discovered.length === 0) {
    throw new Error("No client bundles discovered; x.com layout may have changed.");
  }
  return discovered;
}

function extractOperations(
  bundleContents: string,
  bundleLabel: string,
  targets: Set<string>,
  discovered: Map<string, { queryId: string; bundle: string }>,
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
      discovered.set(operationName, { queryId, bundle: bundleLabel });
      if (discovered.size === targets.size) {
        return;
      }
    }
  }
}

async function fetchAndExtract(
  fetchImpl: typeof fetch,
  bundleUrls: string[],
  targets: Set<string>,
): Promise<Map<string, { queryId: string; bundle: string }>> {
  const discovered = new Map<string, { queryId: string; bundle: string }>();
  const CONCURRENCY = 6;

  for (let i = 0; i < bundleUrls.length; i += CONCURRENCY) {
    const chunk = bundleUrls.slice(i, i + CONCURRENCY);
    await Promise.all(
      chunk.map(async (url) => {
        if (discovered.size === targets.size) {
          return;
        }
        const label = url.split("/").at(-1) ?? url;
        try {
          const js = await fetchText(fetchImpl, url);
          extractOperations(js, label, targets, discovered);
        } catch {
          // ignore failed bundles
        }
      }),
    );
    if (discovered.size === targets.size) {
      break;
    }
  }

  return discovered;
}

export function createRuntimeQueryIdStore(
  options: RuntimeQueryIdsOptions = {},
): RuntimeQueryIdStore {
  const fetchImpl = options.fetchImpl ?? fetch;
  const ttlMs = options.ttlMs ?? DEFAULT_TTL_MS;
  const cachePath = options.cachePath ? path.resolve(options.cachePath) : resolveDefaultCachePath();

  let memorySnapshot: RuntimeQueryIdSnapshot | null = null;
  let loadOnce: Promise<RuntimeQueryIdSnapshot | null> | null = null;
  let refreshInFlight: Promise<RuntimeQueryIdSnapshotInfo | null> | null = null;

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

  const getSnapshotInfo = async (): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    const snapshot = await loadSnapshot();
    if (!snapshot) {
      return null;
    }
    const fetchedAtMs = new Date(snapshot.fetchedAt).getTime();
    const ageMs = Number.isFinite(fetchedAtMs)
      ? Math.max(0, Date.now() - fetchedAtMs)
      : Number.POSITIVE_INFINITY;
    const effectiveTtl = Number.isFinite(snapshot.ttlMs) ? snapshot.ttlMs : ttlMs;
    const isFresh = ageMs <= effectiveTtl;
    return { snapshot, cachePath, ageMs, isFresh };
  };

  const getQueryId = async (operationName: string): Promise<string | null> => {
    const info = await getSnapshotInfo();
    if (!info) {
      return null;
    }
    return info.snapshot.ids[operationName] ?? null;
  };

  const refresh = async (
    operationNames: string[],
    opts: { force?: boolean } = {},
  ): Promise<RuntimeQueryIdSnapshotInfo | null> => {
    if (refreshInFlight) {
      return refreshInFlight;
    }

    refreshInFlight = (async () => {
      const current = await getSnapshotInfo();
      if (!opts.force && current?.isFresh) {
        return current;
      }

      const targets = new Set(operationNames);
      const bundleUrls = await discoverBundles(fetchImpl);
      const discovered = await fetchAndExtract(fetchImpl, bundleUrls, targets);
      if (discovered.size === 0) {
        return current ?? null;
      }

      const ids: Record<string, string> = Object.fromEntries(
        operationNames.flatMap((name): Array<[string, string]> => {
          const queryId = discovered.get(name)?.queryId;
          return queryId ? [[name, queryId]] : [];
        }),
      );

      const snapshot: RuntimeQueryIdSnapshot = {
        fetchedAt: new Date().toISOString(),
        ttlMs,
        ids,
        discovery: {
          pages: [...DISCOVERY_PAGES],
          bundles: bundleUrls.map((url) => url.split("/").at(-1) ?? url),
        },
      };

      await writeSnapshotToDisk(cachePath, snapshot);
      memorySnapshot = snapshot;

      return getSnapshotInfo();
    })().finally(() => {
      refreshInFlight = null;
    });

    return refreshInFlight;
  };

  return {
    cachePath,
    ttlMs,
    getSnapshotInfo,
    getQueryId,
    refresh,
    clearMemory() {
      memorySnapshot = null;
      loadOnce = null;
    },
  };
}

export const runtimeQueryIds = createRuntimeQueryIdStore();
