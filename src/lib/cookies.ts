/**
 * Browser cookie extraction for Twitter authentication.
 * Delegates to @steipete/sweet-cookie for Safari/Chrome/Firefox reads.
 */

import { getCookies } from "@steipete/sweet-cookie";

export interface TwitterCookies {
  authToken: string | null;
  ct0: string | null;
  cookieHeader: string | null;
  source: string | null;
}

export interface CookieExtractionResult {
  cookies: TwitterCookies;
  warnings: string[];
}

/** A browser to read cookies from; the values are `--cookie-source` and config `cookieSource` names. */
export enum CookieSource {
  Safari = "safari",
  Chrome = "chrome",
  Firefox = "firefox",
}

/** The browsers tried, in order, when neither `--cookie-source` nor config names any. */
export const DEFAULT_COOKIE_SOURCES: readonly CookieSource[] = [
  CookieSource.Safari,
  CookieSource.Chrome,
  CookieSource.Firefox,
];

const TWITTER_COOKIE_NAMES = ["auth_token", "ct0"] as const;
const TWITTER_URL = "https://x.com/";
const TWITTER_ORIGINS: string[] = ["https://x.com/", "https://twitter.com/"];
const DEFAULT_COOKIE_TIMEOUT_MS = 30_000;

function normalizeValue(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function cookieHeader(authToken: string, ct0: string): string {
  return `auth_token=${authToken}; ct0=${ct0}`;
}

/** The first of `keys` set to a non-blank value in the environment, with that value trimmed. */
function readEnvCookie(keys: readonly string[]): { key: string; value: string } | undefined {
  for (const key of keys) {
    const value = normalizeValue(process.env[key]);
    if (value) {
      return { key, value };
    }
  }
  return undefined;
}

function resolveSources(cookieSource?: CookieSource | CookieSource[]): CookieSource[] {
  if (Array.isArray(cookieSource)) {
    return cookieSource;
  }
  if (cookieSource) {
    return [cookieSource];
  }
  return [...DEFAULT_COOKIE_SOURCES];
}

function labelForSource(
  source: CookieSource,
  options: { chromeProfile?: string; firefoxProfile?: string },
): string {
  switch (source) {
    case CookieSource.Safari:
      return "Safari";
    case CookieSource.Chrome:
      return options.chromeProfile
        ? `Chrome profile "${options.chromeProfile}"`
        : "Chrome default profile";
    case CookieSource.Firefox:
      return options.firefoxProfile
        ? `Firefox profile "${options.firefoxProfile}"`
        : "Firefox default profile";
  }
}

function missingCookiesWarning(source: CookieSource): string {
  switch (source) {
    case CookieSource.Safari:
      return "No Twitter cookies found in Safari. Make sure you are logged into x.com in Safari.";
    case CookieSource.Chrome:
      return "No Twitter cookies found in Chrome. Make sure you are logged into x.com in Chrome.";
    case CookieSource.Firefox:
      return "No Twitter cookies found in Firefox. Make sure you are logged into x.com in Firefox and the profile exists.";
  }
}

function pickCookieValue(
  cookies: Array<{ name?: string; value?: string; domain?: string }>,
  name: (typeof TWITTER_COOKIE_NAMES)[number],
): string | null {
  const matches = cookies.filter((c) => c?.name === name && typeof c.value === "string");
  if (matches.length === 0) {
    return null;
  }

  const preferred = matches.find((c) => (c.domain ?? "").endsWith("x.com"));
  if (preferred?.value) {
    return preferred.value;
  }

  const twitter = matches.find((c) => (c.domain ?? "").endsWith("twitter.com"));
  if (twitter?.value) {
    return twitter.value;
  }

  return matches[0]?.value ?? null;
}

async function readTwitterCookiesFromBrowser(options: {
  source: CookieSource;
  chromeProfile?: string;
  firefoxProfile?: string;
  cookieTimeoutMs?: number;
}): Promise<CookieExtractionResult> {
  const { cookies, warnings: providerWarnings } = await getCookies({
    url: TWITTER_URL,
    origins: TWITTER_ORIGINS,
    names: [...TWITTER_COOKIE_NAMES],
    browsers: [options.source],
    mode: "merge",
    chromeProfile: options.chromeProfile,
    firefoxProfile: options.firefoxProfile,
    timeoutMs: options.cookieTimeoutMs,
  });

  const authToken = pickCookieValue(cookies, "auth_token") || null;
  const ct0 = pickCookieValue(cookies, "ct0") || null;

  if (authToken && ct0) {
    return {
      cookies: {
        authToken,
        ct0,
        cookieHeader: cookieHeader(authToken, ct0),
        source: labelForSource(options.source, options),
      },
      warnings: [...providerWarnings],
    };
  }

  return {
    cookies: { authToken, ct0, cookieHeader: null, source: null },
    warnings: [...providerWarnings, missingCookiesWarning(options.source)],
  };
}

export async function extractCookiesFromSafari(): Promise<CookieExtractionResult> {
  return readTwitterCookiesFromBrowser({ source: CookieSource.Safari });
}

export async function extractCookiesFromChrome(profile?: string): Promise<CookieExtractionResult> {
  return readTwitterCookiesFromBrowser({ source: CookieSource.Chrome, chromeProfile: profile });
}

export async function extractCookiesFromFirefox(profile?: string): Promise<CookieExtractionResult> {
  return readTwitterCookiesFromBrowser({ source: CookieSource.Firefox, firefoxProfile: profile });
}

/**
 * Resolve Twitter credentials from multiple sources.
 * Priority: CLI args > environment variables > browsers (ordered).
 */
export async function resolveCredentials(options: {
  authToken?: string;
  ct0?: string;
  cookieSource?: CookieSource | CookieSource[];
  chromeProfile?: string;
  firefoxProfile?: string;
  cookieTimeoutMs?: number;
}): Promise<CookieExtractionResult> {
  const cookieTimeoutMs =
    typeof options.cookieTimeoutMs === "number" &&
    Number.isFinite(options.cookieTimeoutMs) &&
    options.cookieTimeoutMs > 0
      ? options.cookieTimeoutMs
      : process.platform === "darwin"
        ? DEFAULT_COOKIE_TIMEOUT_MS
        : undefined;

  const envAuthToken = options.authToken
    ? undefined
    : readEnvCookie(["AUTH_TOKEN", "TWITTER_AUTH_TOKEN"]);
  const envCt0 = options.ct0 ? undefined : readEnvCookie(["CT0", "TWITTER_CT0"]);
  const authToken = options.authToken || envAuthToken?.value || null;
  const ct0 = options.ct0 || envCt0?.value || null;
  const envKey = envAuthToken?.key ?? envCt0?.key;
  const sourceLabel =
    options.authToken || options.ct0 ? "CLI argument" : envKey ? `env ${envKey}` : null;

  if (authToken && ct0) {
    return {
      cookies: { authToken, ct0, cookieHeader: cookieHeader(authToken, ct0), source: sourceLabel },
      warnings: [],
    };
  }

  // Browsers are read one at a time, in order, stopping at the first with both cookies.
  const warnings: string[] = [];
  const sourcesToTry = resolveSources(options.cookieSource);
  for (const source of sourcesToTry) {
    const res = await readTwitterCookiesFromBrowser({
      source,
      chromeProfile: options.chromeProfile,
      firefoxProfile: options.firefoxProfile,
      cookieTimeoutMs,
    });
    warnings.push(...res.warnings);
    if (res.cookies.authToken && res.cookies.ct0) {
      return { cookies: res.cookies, warnings };
    }
  }

  return {
    cookies: { authToken, ct0, cookieHeader: null, source: sourceLabel },
    warnings: [
      ...warnings,
      ...(authToken
        ? []
        : [
            "Missing auth_token - provide via --auth-token, AUTH_TOKEN env var, or login to x.com in Safari/Chrome/Firefox",
          ]),
      ...(ct0
        ? []
        : [
            "Missing ct0 - provide via --ct0, CT0 env var, or login to x.com in Safari/Chrome/Firefox",
          ]),
    ],
  };
}
