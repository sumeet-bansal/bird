import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { copyFile, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { validate } from "./decode.js";
import defaultOverrides from "./features.json" with { type: "json" };

export type FeatureOverrides = {
  global?: Record<string, boolean>;
  sets?: Record<string, Record<string, boolean>>;
};

type NormalizedFeatureOverrides = {
  global: Record<string, boolean>;
  sets: Record<string, Record<string, boolean>>;
};

export type FeatureOverridesSnapshot = {
  cachePath: string;
  overrides: FeatureOverrides;
};

const DEFAULT_CACHE_FILENAME = "features.json";
let cachedOverrides: NormalizedFeatureOverrides | null = null;

/** A JSON object keyed by flag or set name; its values are read entry by entry. */
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** The boolean entries of `value`; a value that is not an object holds no flags. */
function readFeatureMap(value: unknown): Record<string, boolean> {
  const map = validate(JsonObjectSchema, value);
  if (!map.success) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(map.data).filter(
      (entry): entry is [string, boolean] => typeof entry[1] === "boolean",
    ),
  );
}

/**
 * Reads overrides from the feature cache, `BIRD_FEATURES_JSON`, or the bundled defaults. A
 * malformed part costs only itself: a `global` or `sets` that is not an object reads as empty, a
 * flag whose value is not a boolean is dropped, and so is a set left with no flags.
 */
function normalizeOverrides(value: unknown): NormalizedFeatureOverrides {
  const record = validate(JsonObjectSchema, value);
  if (!record.success) {
    return { global: {}, sets: {} };
  }
  const rawSets = validate(JsonObjectSchema, record.data["sets"]);
  const sets = Object.fromEntries(
    Object.entries(rawSets.success ? rawSets.data : {})
      .map(([setName, setValue]) => [setName, readFeatureMap(setValue)] as const)
      .filter(([, flags]) => Object.keys(flags).length > 0),
  );
  return { global: readFeatureMap(record.data["global"]), sets };
}

function mergeOverrides(
  base: NormalizedFeatureOverrides,
  next: NormalizedFeatureOverrides,
): NormalizedFeatureOverrides {
  const sets: Record<string, Record<string, boolean>> = { ...base.sets };
  for (const [setName, overrides] of Object.entries(next.sets)) {
    const existing = sets[setName];
    sets[setName] = existing ? { ...existing, ...overrides } : { ...overrides };
  }
  return {
    global: { ...base.global, ...next.global },
    sets,
  };
}

function toFeatureOverrides(overrides: NormalizedFeatureOverrides): FeatureOverrides {
  const result: FeatureOverrides = {};
  if (Object.keys(overrides.global).length > 0) {
    result.global = overrides.global;
  }
  const setEntries = Object.entries(overrides.sets).filter(
    ([, value]) => Object.keys(value).length > 0,
  );
  if (setEntries.length > 0) {
    result.sets = Object.fromEntries(setEntries);
  }
  return result;
}

function resolveFeaturesCachePath(): string {
  const override = process.env["BIRD_FEATURES_CACHE"] ?? process.env["BIRD_FEATURES_PATH"];
  if (override && override.trim().length > 0) {
    return path.resolve(override.trim());
  }
  return path.join(homedir(), ".config", "bird", DEFAULT_CACHE_FILENAME);
}

function readOverridesFromFile(cachePath: string): NormalizedFeatureOverrides | null {
  if (!existsSync(cachePath)) {
    return null;
  }
  try {
    const raw = readFileSync(cachePath, "utf8");
    return normalizeOverrides(JSON.parse(raw));
  } catch {
    return null;
  }
}

function readOverridesFromEnv(): NormalizedFeatureOverrides | null {
  const raw = process.env["BIRD_FEATURES_JSON"];
  if (!raw || raw.trim().length === 0) {
    return null;
  }
  try {
    return normalizeOverrides(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function writeOverridesToDisk(
  cachePath: string,
  overrides: NormalizedFeatureOverrides,
): Promise<void> {
  const payload = toFeatureOverrides(overrides);
  // Per-call random suffix prevents tmp-FILE collisions between concurrent
  // bird processes (each write lands intact). It does NOT serialize the
  // read-modify-write cycle: two processes healing simultaneously still race,
  // and the last rename wins with a payload derived from stale state. Accepted
  // for a single-user CLI; a lock/retry loop isn't worth the plumbing here.
  const tmpPath = `${cachePath}.tmp.${randomBytes(6).toString("hex")}`;
  await mkdir(path.dirname(cachePath), { recursive: true });
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  await rename(tmpPath, cachePath);
}

export function loadFeatureOverrides(): NormalizedFeatureOverrides {
  if (cachedOverrides) {
    return cachedOverrides;
  }
  const base = normalizeOverrides(defaultOverrides);
  const fromFile = readOverridesFromFile(resolveFeaturesCachePath());
  const fromEnv = readOverridesFromEnv();
  const withFile = fromFile ? mergeOverrides(base, fromFile) : base;
  const merged = fromEnv ? mergeOverrides(withFile, fromEnv) : withFile;
  cachedOverrides = merged;
  return merged;
}

export function getFeatureOverridesSnapshot(): FeatureOverridesSnapshot {
  const overrides = toFeatureOverrides(loadFeatureOverrides());
  return {
    cachePath: resolveFeaturesCachePath(),
    overrides,
  };
}

export function applyFeatureOverrides(
  setName: string,
  base: Record<string, boolean>,
): Record<string, boolean> {
  const overrides = loadFeatureOverrides();
  const globalOverrides = overrides.global;
  const setOverrides = overrides.sets[setName];
  if (
    Object.keys(globalOverrides).length === 0 &&
    (!setOverrides || Object.keys(setOverrides).length === 0)
  ) {
    return base;
  }
  if (setOverrides) {
    return {
      ...base,
      ...globalOverrides,
      ...setOverrides,
    };
  }

  return {
    ...base,
    ...globalOverrides,
  };
}

export async function refreshFeatureOverridesCache(): Promise<FeatureOverridesSnapshot> {
  const cachePath = resolveFeaturesCachePath();
  const base = normalizeOverrides(defaultOverrides);
  const fromFile = readOverridesFromFile(cachePath);
  const merged = mergeOverrides(base, fromFile ?? { global: {}, sets: {} });
  await writeOverridesToDisk(cachePath, merged);
  cachedOverrides = null;
  return { cachePath, overrides: toFeatureOverrides(merged) };
}

/**
 * Merge `flags` into the persisted overrides for `setName` (`'global'` for the
 * global set), write the cache file, and invalidate the in-memory cache.
 */
export async function addFeatureOverrides(
  setName: string,
  flags: Record<string, boolean>,
): Promise<FeatureOverridesSnapshot> {
  const cachePath = resolveFeaturesCachePath();
  const fromFile = readOverridesFromFile(cachePath);
  if (fromFile === null && existsSync(cachePath)) {
    await copyFile(cachePath, `${cachePath}.bak`);
  }
  const base = fromFile ?? { global: {}, sets: {} };
  const addition: NormalizedFeatureOverrides =
    setName === "global" ? { global: flags, sets: {} } : { global: {}, sets: { [setName]: flags } };
  const fileMerged = mergeOverrides(base, addition);
  await writeOverridesToDisk(cachePath, fileMerged);
  cachedOverrides = null;
  return getFeatureOverridesSnapshot();
}

export function clearFeatureOverridesCache(): void {
  cachedOverrides = null;
}
