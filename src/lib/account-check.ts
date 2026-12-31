import { HaltReason } from "./halt.js";

/** The requests that say which account a session belongs to, and what the settings page shows. */

/**
 * The one request `bird sync` and `bird sync --resume` check the account with, and the first
 * `getCurrentUser` makes: the web app's own settings page, whose HTML names the signed-in
 * account's id and handle. The API URLs that name them can answer a healthy session with a 404.
 */
export const ACCOUNT_CHECK_URL = "https://x.com/settings/account";

/** The settings pages, which are HTML; every other candidate answers with JSON. */
export const CURRENT_USER_PAGES = [ACCOUNT_CHECK_URL, "https://twitter.com/settings/account"];

/**
 * Every URL `getCurrentUser` tries, in order, the pinned one first. Which of the others a healthy
 * session may call varies, so a rejection from one of them says nothing about the session.
 */
export const CURRENT_USER_URLS = [
  ACCOUNT_CHECK_URL,
  "https://x.com/i/api/account/settings.json",
  "https://api.twitter.com/1.1/account/settings.json",
  "https://x.com/i/api/account/verify_credentials.json?skip_status=true&include_entities=false",
  "https://api.twitter.com/1.1/account/verify_credentials.json?skip_status=true&include_entities=false",
  "https://twitter.com/settings/account",
];

/** Whether `url` is one of `getCurrentUser`'s other candidates, whose rejection halts nothing. */
export function isAccountCheckFallback(url: string): boolean {
  return url !== ACCOUNT_CHECK_URL && CURRENT_USER_URLS.includes(url);
}

const SCREEN_NAME = /"screen_name":"([^"]+)"/;
const USER_ID = /"user_id"\s*:\s*"(\d+)"/;
const NAME = /"name":"([^"\\]*(?:\\.[^"\\]*)*)"/;

/** The signed-in account as a settings page's HTML names it; undefined without an id and handle. */
export function accountOnPage(
  html: string,
): { id: string; username: string; name: string } | undefined {
  const username = SCREEN_NAME.exec(html)?.[1];
  const id = USER_ID.exec(html)?.[1];
  const name = NAME.exec(html)?.[1]?.replace(/\\"/g, '"');
  return username && id ? { id, username, name: name || username } : undefined;
}

const X_HOST = /^(?:[a-z]+\.)?(?:x|twitter)\.com$/;
const LOCK_PATH = /^\/account\/access(?:\/|$)/;
const LOGIN_PATH = /^\/(?:i\/flow\/)?login(?:\/|$)/;
const LOCK_WORDS = /account (?:has been|is) (?:temporarily )?locked/i;

/** What the page evidence is read from. A redirect is either followed, or a 3xx with its target. */
export type PageResponse = Pick<Response, "status" | "url" | "headers">;

/** The path on X that a request for `url` was sent on to, or `url`'s own; undefined off X. */
function landedOn(url: string, response: PageResponse): string | undefined {
  const isRedirect = response.status >= 300 && response.status < 400;
  const target = isRedirect ? response.headers.get("location") : response.url;
  try {
    const { hostname, pathname } = new URL(target || url, url);
    return X_HOST.test(hostname) ? pathname : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What the answer to a settings page says plainly against the session: X sends a locked account to
 * `/account/access` and a session it rejects to a login page. The page's own words count only
 * where it names no account, so a healthy page that carries them somewhere isn't a lock.
 */
export function accountPageEvidence(
  url: string,
  response: PageResponse,
  body: string,
): { reason: HaltReason; detail: string } | undefined {
  if (!CURRENT_USER_PAGES.includes(url)) {
    return undefined;
  }
  const path = landedOn(url, response) ?? "";
  if (LOCK_PATH.test(path)) {
    return { reason: HaltReason.Locked, detail: "redirected to the page for locked accounts" };
  }
  if (LOGIN_PATH.test(path)) {
    return { reason: HaltReason.Auth, detail: "redirected to the login page" };
  }
  const words = accountOnPage(body) ? undefined : LOCK_WORDS.exec(body)?.[0];
  return words === undefined ? undefined : { reason: HaltReason.Locked, detail: words };
}
