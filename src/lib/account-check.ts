/** The requests that say which account a session belongs to. */

/**
 * The one request `bird sync` and `bird sync --resume` check the account with. It answers with the
 * user object, id and handle included; `account/settings.json` is documented to name the handle
 * alone.
 */
export const ACCOUNT_CHECK_URL =
  "https://x.com/i/api/account/verify_credentials.json?skip_status=true&include_entities=false";

/**
 * Every API URL `getCurrentUser` tries, in order, the pinned one among them. Which of the others a
 * healthy session may call varies, so a rejection from one of them says nothing about the session.
 */
export const CURRENT_USER_URLS = [
  "https://x.com/i/api/account/settings.json",
  "https://api.twitter.com/1.1/account/settings.json",
  ACCOUNT_CHECK_URL,
  "https://api.twitter.com/1.1/account/verify_credentials.json?skip_status=true&include_entities=false",
];

/** The settings pages `getCurrentUser` reads the account out of when no API URL names it. */
export const CURRENT_USER_PAGES = [
  "https://x.com/settings/account",
  "https://twitter.com/settings/account",
];

/** Whether `url` is one of `getCurrentUser`'s other candidates, whose rejection halts nothing. */
export function isAccountCheckFallback(url: string): boolean {
  return url !== ACCOUNT_CHECK_URL && [...CURRENT_USER_URLS, ...CURRENT_USER_PAGES].includes(url);
}
