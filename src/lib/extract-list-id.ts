// ABOUTME: Extract list ID from an X/Twitter list URL.
// ABOUTME: Returns list ID or null if input is invalid.

const LIST_URL_REGEX = /(?:twitter\.com|x\.com)\/i\/lists\/(\d+)/i;
const LIST_ID_REGEX = /^\d{5,}$/;

export function extractListId(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }
  const urlId = LIST_URL_REGEX.exec(trimmed)?.[1];
  if (urlId !== undefined) {
    return urlId;
  }
  if (LIST_ID_REGEX.test(trimmed)) {
    return trimmed;
  }
  return null;
}
