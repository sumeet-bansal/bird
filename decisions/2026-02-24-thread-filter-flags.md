# Thread filter flags

## Status

**Accepted**

## Context

`bird bookmarks` already narrowed and expanded thread context with `--author-chain`, `--author-only`, `--full-chain-only`, and `--thread-meta`. `bird thread` returned the whole conversation with no way to keep only the author's chain or the reply path through the focal tweet.

## Decision

- `bird thread` gets `--author-chain`, `--author-only`, `--rooted-thread`, and `--thread-meta`, reusing the pure functions in `src/lib/thread-filters.ts` unchanged.
- Filtering happens in the command layer (`src/commands/read.ts`) after every page is collected. `getThread()` and `getThreadPaged()` stay pure data fetchers, so paging and filtering stay independent.
- The reply-path flag is `--rooted-thread`, not `--full-chain-only`. On `bookmarks`, `--full-chain-only` expands output to the whole chain around a bookmark; on `thread` it narrows the conversation to the chain from the root through the focal tweet and its descendants. Sharing the name would give one flag two opposite effects.
- `--include-parent` stays bookmarks-only.

## Approaches Considered

- **Filter inside the client.** Rejected: every paging path would need to know about filters, and the other commands that fetch threads would get filtered data they didn't ask for.
- **Reuse `--full-chain-only` on `thread`.** Rejected for the opposite-semantics reason above.
