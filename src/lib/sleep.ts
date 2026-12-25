/**
 * Waits `ms` through `setTimeout`, for every pause whose length comes from a flag or a response
 * header (`--min-delay-ms`, `--delay`, `Retry-After`, media `check_after_secs`). It keeps
 * `setTimeout`'s clamping on purpose: a duration above 2^31-1 ms, or at or below 0, or NaN fires
 * after 1 ms, where `Bun.sleep` would wait the full time or not at all. Whether these pauses move
 * to `Bun.sleep` is an open operator decision, since pause and rate behavior is the operator's call.
 */
export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}
