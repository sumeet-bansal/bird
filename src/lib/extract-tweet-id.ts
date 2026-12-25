/**
 * Extract tweet ID from a Twitter/X URL or return the input unchanged if it's already an ID.
 */
const TWEET_URL_REGEX = /(?:twitter\.com|x\.com)\/(?:\w+\/status|i\/web\/status)\/(\d+)/i;

export function extractTweetId(input: string): string {
  // If it's a URL, extract the tweet ID
  const urlId = TWEET_URL_REGEX.exec(input)?.[1];
  if (urlId !== undefined) {
    return urlId;
  }
  // Assume it's already an ID
  return input;
}
