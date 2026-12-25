import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import JSON5 from "json5";
import { z } from "zod";
import { CookieSource } from "../lib/cookies.js";
import { validate } from "../lib/decode.js";

const CookieSourceSchema = z.enum(CookieSource);

/** A number of milliseconds or a count, which the resolvers also accept as a numeric string. */
const ConfigNumberSchema = z.union([z.number(), z.string()]);

/**
 * `~/.config/bird/config.json5` and `./.birdrc.json5`, per README "Credentials and config". Every
 * field is optional and keys it doesn't name are ignored. Cookie-source names are normalized and
 * checked where credentials resolve, as `--cookie-source` values are.
 */
const BirdConfigSchema = z.object({
  chromeProfile: z.string().optional(),
  chromeProfileDir: z.string().optional(),
  firefoxProfile: z.string().optional(),
  cookieSource: z.union([z.string(), z.array(z.unknown())]).optional(),
  cookieTimeoutMs: ConfigNumberSchema.optional(),
  timeoutMs: ConfigNumberSchema.optional(),
  quoteDepth: ConfigNumberSchema.optional(),
});

export type BirdConfig = z.output<typeof BirdConfigSchema>;

const configFieldSchemas = new Map<string, z.ZodType>(Object.entries(BirdConfigSchema.shape));

/** A JSON5 object, as each config file must hold; its fields are checked once the files merge. */
const JsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * The config the merged files hold. A field of the wrong type costs only itself and is ignored;
 * since files merge first, a local field still masks the global one, whatever its type.
 */
function decodeConfig(merged: Record<string, unknown>): BirdConfig {
  const wellTyped = Object.fromEntries(
    Object.entries(merged).filter(
      ([key, field]) => configFieldSchemas.get(key)?.safeParse(field).success ?? true,
    ),
  );
  const config = validate(BirdConfigSchema, wellTyped);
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

/** A config file's top-level fields; a file whose top level is not an object holds none. */
function readConfigFile(path: string, warn: (message: string) => void): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }
  try {
    const raw = readFileSync(path, "utf8");
    const fields = validate(JsonObjectSchema, JSON5.parse(raw));
    return fields.success ? fields.data : {};
  } catch (error) {
    warn(
      `Failed to parse config at ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {};
  }
}

export function loadConfig(home: string, warn: (message: string) => void): BirdConfig {
  const globalPath = join(home, ".config", "bird", "config.json5");
  const localPath = join(process.cwd(), ".birdrc.json5");

  return decodeConfig({
    ...readConfigFile(globalPath, warn),
    ...readConfigFile(localPath, warn),
  });
}
