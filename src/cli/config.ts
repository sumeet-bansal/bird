import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import JSON5 from "json5";
import { z } from "zod";
import { CookieSource } from "../lib/cookies.js";
import { validate } from "../lib/decode.js";
import { HomePage, type ReadIntervals } from "../lib/home-page.js";
import { isNotFound } from "../lib/store/files.js";
import { resolveStoreDir } from "../lib/store/location.js";

const CookieSourceSchema = z.enum(CookieSource);

/** A number of milliseconds or a count, which the resolvers also accept as a numeric string. */
const ConfigNumberSchema = z.union([z.number(), z.string()]);

/**
 * `~/.config/bird/config.json5` and `./.birdrc.json5`, per README "Credentials and config". Every
 * field is optional and keys it doesn't name are ignored. Cookie-source names are normalized and
 * checked where credentials resolve, as `--cookie-source` values are.
 */
const SyncConfigSchema = z.object({
  dailyRequests: z.number().int().positive().optional(),
  accountDailyRequests: z.number().int().positive().optional(),
  bookmarksWalkDays: z.number().positive().optional(),
  likesWalkDays: z.number().positive().optional(),
  /** Whether this machine runs `bird sync timelines`, and the minutes between reads of a page. */
  timelines: z
    .union([
      z.boolean(),
      // Strict: a misspelled page would quietly be read at the default interval.
      z.strictObject({
        forYou: z.number().positive().optional(),
        following: z.number().positive().optional(),
      }),
    ])
    .optional(),
  /** Whether this machine runs `bird sync grok`. */
  grok: z.boolean().optional(),
});

const DEFAULT_TIMELINES_MINUTES = 30;

/**
 * How often this machine's timelines job reads each page, or undefined when it runs none:
 * `sync.timelines` is `true` for the default interval of both, or gives a page's own.
 */
export function timelineIntervals(config: BirdConfig): ReadIntervals | undefined {
  const setting = config.sync?.timelines ?? false;
  if (setting === false) {
    return undefined;
  }
  const minutes = setting === true ? {} : setting;
  return {
    [HomePage.ForYou]: minutes.forYou ?? DEFAULT_TIMELINES_MINUTES,
    [HomePage.Following]: minutes.following ?? DEFAULT_TIMELINES_MINUTES,
  };
}

/** What each of these fields of `sync` must be; an unusable value stops the command. */
const REQUIRED_USABLE = {
  dailyRequests: "a positive whole number",
  accountDailyRequests: "a positive whole number",
  timelines: "true, false, or { forYou, following } in minutes",
  grok: "true or false",
} as const;

const BirdConfigSchema = z.object({
  chromeProfile: z.string().optional(),
  chromeProfileDir: z.string().optional(),
  firefoxProfile: z.string().optional(),
  cookieSource: z.union([z.string(), z.array(z.unknown())]).optional(),
  cookieTimeoutMs: ConfigNumberSchema.optional(),
  timeoutMs: ConfigNumberSchema.optional(),
  quoteDepth: ConfigNumberSchema.optional(),
  /** The store: the response archive, the collections ledger, the index, sync's state. */
  storeDir: z.string().trim().min(1).optional(),
  /** `bird sync`'s request limits, the days between its walks, and the other jobs it has. */
  sync: SyncConfigSchema.optional(),
});

export type BirdConfig = z.output<typeof BirdConfigSchema>;

/** A JSON5 object, as each config file must hold; its fields are checked once the files merge. */
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** The fields of `object` that have the type `shape` gives them, or that it doesn't name. */
function wellTyped(
  shape: Record<string, z.ZodType>,
  object: Record<string, unknown>,
): Record<string, unknown> {
  const schemas = new Map(Object.entries(shape));
  return Object.fromEntries(
    Object.entries(object).filter(
      ([key, field]) => schemas.get(key)?.safeParse(field).success ?? true,
    ),
  );
}

/**
 * The config the merged files hold. Throws when `storeDir`, one of `sync`'s two request limits,
 * `sync.timelines` or `sync.grok` has a value that can't be used: a default would miss the store's
 * halt, raise the limit, send the requests the timelines job is there to save, or leave the chats
 * unread. Any other field of the wrong type costs only itself and is ignored, inside `sync` too. Since files merge
 * first, a local field masks the global one, whatever its type.
 */
function decodeConfig(merged: Record<string, unknown>): BirdConfig {
  const sync = JsonObjectSchema.safeParse(merged["sync"]);
  if (!BirdConfigSchema.shape.storeDir.safeParse(merged["storeDir"]).success) {
    throw new Error("Invalid config: storeDir must be a path.");
  }
  for (const field of ["dailyRequests", "accountDailyRequests", "timelines", "grok"] as const) {
    if (!SyncConfigSchema.shape[field].safeParse(sync.data?.[field]).success) {
      throw new Error(`Invalid config: sync.${field} must be ${REQUIRED_USABLE[field]}.`);
    }
  }
  const config = validate(
    BirdConfigSchema,
    wellTyped(BirdConfigSchema.shape, {
      ...merged,
      ...(sync.success ? { sync: wellTyped(SyncConfigSchema.shape, sync.data) } : {}),
    }),
  );
  return config.success ? config.data : {};
}

function parseCookieSource(value: string): CookieSource {
  const parsed = CookieSourceSchema.safeParse(value.trim().toLowerCase());
  if (parsed.success) {
    return parsed.data;
  }
  throw new Error(
    `Invalid --cookie-source "${value}". Allowed: ${Object.values(CookieSource).join(", ")}.`,
  );
}

export const collectCookieSource = (
  value: string,
  previous: CookieSource[] = [],
): CookieSource[] => [...previous, parseCookieSource(value)];

export function resolveCookieSourceOrder(
  input: BirdConfig["cookieSource"],
): CookieSource[] | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (typeof input === "string") {
    return [parseCookieSource(input)];
  }
  const sources = input
    .filter((entry): entry is string => typeof entry === "string")
    .map((entry) => parseCookieSource(entry));
  return sources.length > 0 ? sources : undefined;
}

export function resolveTimeoutMs(
  ...values: Array<string | number | undefined | null>
): number | undefined {
  for (const value of values) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    const parsed = typeof value === "number" ? value : Number(value);
    if (Number.isFinite(parsed) && parsed > 0) {
      return parsed;
    }
  }
  return undefined;
}

export function resolveQuoteDepth(
  ...values: Array<string | number | undefined | null>
): number | undefined {
  for (const value of values) {
    if (value === undefined || value === null || value === "") {
      continue;
    }
    const parsed = typeof value === "number" ? value : Number.parseInt(value, 10);
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed);
    }
  }
  return undefined;
}

/**
 * A config file's top-level fields; a file whose top level is not an object holds none. Throws
 * when the file can't be read or parsed: the store and the request cap it sets are then unknown.
 */
function readConfigFile(path: string): Record<string, unknown> {
  try {
    const raw = readFileSync(path, "utf8");
    const fields = validate(JsonObjectSchema, JSON5.parse(raw));
    return fields.success ? fields.data : {};
  } catch (error) {
    // Only this code says there is no such file; a directory that can't be entered may hold one.
    if (isNotFound(error)) {
      return {};
    }
    throw new Error(
      `Failed to parse config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

/** Whether `dir` is a directory or still to be made; not a file, nor somewhere out of reach. */
function isUsableDirectory(dir: string): boolean {
  try {
    return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ?? true;
  } catch {
    return false;
  }
}

/**
 * The folder `BIRD_ARCHIVE_DIR` sends this process's responses to, undefined when it isn't set.
 * Throws when it isn't an absolute path (or one from `~/`) to a directory bird can use: a relative
 * one would name another folder in each place a command is started from.
 */
export function resolveArchiveDir(value: string | undefined, home: string): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const dir = value.startsWith("~/") ? join(home, value.slice(2)) : value;
  if (!isAbsolute(dir) || !isUsableDirectory(dir)) {
    throw new Error("BIRD_ARCHIVE_DIR must be an absolute path to a directory bird can use.");
  }
  return dir;
}

/**
 * The merged config. Throws when a file that exists can't be read or parsed, or names a store or a
 * request cap that can't be used.
 */
export function loadConfig(home: string): BirdConfig {
  const globalPath = join(home, ".config", "bird", "config.json5");
  const localPath = join(process.cwd(), ".birdrc.json5");

  const config = decodeConfig({
    ...readConfigFile(globalPath),
    ...readConfigFile(localPath),
  });
  if (
    config.storeDir !== undefined &&
    !isUsableDirectory(resolveStoreDir({ configured: config.storeDir, home }))
  ) {
    throw new Error("Invalid config: storeDir must be a directory bird can use.");
  }
  return config;
}
