export const CONSERVATIVE_RETRY_DELAY_MS = 60_000;

const WHOLE_NON_NEGATIVE_INTEGER_PATTERN = /^\d+$/;
const HTTP_IMF_FIXDATE_PATTERN =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

function parseWholeNonNegativeInteger(value: string): number | undefined {
  if (!WHOLE_NON_NEGATIVE_INTEGER_PATTERN.test(value)) {
    return undefined;
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    return undefined;
  }
  return parsed;
}

function representableDate(ms: number): Date | undefined {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) {
    return undefined;
  }
  return date;
}

export function retryAtIso(date: Date, nowMs = Date.now()): string {
  if (Number.isNaN(date.getTime())) {
    return conservativeRetryAt(nowMs).toISOString();
  }
  return date.toISOString();
}

export function parseRetryAt(
  headers: Record<string, string>,
  nowMs = Date.now(),
): Date | undefined {
  const retryAfter = headers["retry-after"];
  if (retryAfter) {
    const trimmed = retryAfter.trim();
    const deltaSeconds = parseWholeNonNegativeInteger(trimmed);
    if (deltaSeconds !== undefined) {
      return representableDate(nowMs + deltaSeconds * 1000) ?? conservativeRetryAt(nowMs);
    }
    if (HTTP_IMF_FIXDATE_PATTERN.test(trimmed)) {
      const httpDate = representableDate(Date.parse(trimmed));
      if (!httpDate || httpDate.getTime() <= nowMs) {
        return conservativeRetryAt(nowMs);
      }
      return httpDate;
    }
  }

  const reset = headers["x-rate-limit-reset"];
  if (reset) {
    const epoch = parseWholeNonNegativeInteger(reset.trim());
    const resetDate = epoch === undefined ? undefined : representableDate(epoch * 1000);
    if (!resetDate || resetDate.getTime() <= nowMs) {
      return conservativeRetryAt(nowMs);
    }
    return resetDate;
  }

  return undefined;
}

export function conservativeRetryAt(nowMs = Date.now()): Date {
  return new Date(nowMs + CONSERVATIVE_RETRY_DELAY_MS);
}
