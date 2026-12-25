# Standards quest, 2026-12-25

## Status

**Done** for all planned work. D5, D6, D8, and D10 are open for the operator.

## Commits on `main`

| Commit | Change |
| --- | --- |
| `b78b4b1` | Retry-After test no longer depends on the clock |
| `ae7574f` | Toolchain moved to bun (`bun test`, the Brave keychain patch through bun's `patchedDependencies`); library surface removed |
| `c838818` | oxlint config with exhaustive-switch rules; oxfmt replaces biome |
| `777d69a` | Tests typechecked |
| `ddce1de` | README rewritten for the fork; AGENTS.md, CLAUDE.md, `decisions/` |
| `200e3cf` | One query-ID candidate sequence |
| `a8a0cef` | The build inlines only the version and sha, so a `BIRD_*` variable in the build shell is no longer inlined into the binary |
| `9e3b746` | zod decode helper, shared GraphQL schemas, per-entry isolation, archive validator |
| `4f56a96` | One refresh-on-404 retry |
| `d346de7`, `6743789`, `731ebda`, `39f78c8`, `4a5076e`, `3c568c6` | zod for config and caches, lists, timelines, mutations, users, then search, tweet detail, DMs, and news |
| `625fa3d` | Schemas accept `null` wherever they accept absent; `decodeValue` |
| `2fc50cd` | String enums for the seven closed kinds, switched exhaustively |
| `8b57fda` | Dead code deleted; knip runs in `check` |
| `83a20b6` | Immutable transforms, es-toolkit, `Bun.sleep` for fixed waits |
| `05a24fb` | `noUncheckedIndexedAccess` and `noPropertyAccessFromIndexSignature` on |
| `46147fb` | Multi-job modules split along their jobs |

## Live binary

The commits after `625fa3d` are not in the live binary.

| Swap | Before | After |
| --- | --- | --- |
| 1 | `0.10.1 (4d811a79)` | `0.10.1 (c838818a)` |
| 2 | `0.10.1 (c838818a)` | `0.10.1 (625fa3da)` |

Each swap ran `whoami` plus one `capture-page detail --tweet-id 20` and one `capture-page bookmarks --count 5`:

- All exited `0` with outcome `ok`.
- Every manifest and capture file passed knowledge-base `CaptureManifestSchema` and `CapturedResponseSchema`.
- Capture-file and header key sets match between the two swaps.

## Checks on `46147fb`

- typecheck: 0 errors, `tests/` and `scripts/` included.
- lint: 0 errors and 100 warnings (397 after the oxlint move), all `no-unsafe-type-assertion`: 7 in `src`, 93 in tests.
- knip: clean. format:check: clean.
- `bun test`: 710 pass, 0 fail, 43 skip. The skipped tests are the live suite.
- The archive validator passes on every archived operation, run over up to 2,000 files per operation.

## Decisions taken

- **Listed in `2026-12-25-side-project-standards.md`:**
  - D1: drop the npm, dist, and library surface.
  - D2: delete the Pages site.
  - D3: keep the CHANGELOG and fold session notes into a decision record.
  - D4: make the package private `bird`.
  - D7: drop coverage thresholds.
  - D9: keep `.js` import extensions.
- **The schema-mismatch policy:** `2026-12-25-schema-mismatches.md`.
- **Rulings made during review:**
  - A list's `createdAt` may be a number, which is what X sends.
  - Nonsense config values are ignored field by field, for example `timeoutMs: true`.
  - A write's result schema describes only the fields its caller reads.
  - `about --json` omits a field that is `null`.
  - A `null` `last_read_event_id` still means unread.
  - Null elements inside an `errors` array still fail; the old code crashed on them.

## Open for the operator

D5, D6, D8, and D10 each list options and a recommendation in `2026-12-25-side-project-standards.md`.

## Follow-ups

- **Engagement and bookmark errors:** a decode failure rejects the call instead of returning an error result, because the `return` has no `await`.
- **Code still short of the standard:**
  - `getUserTweets` survives only for tests.
  - `AttemptResult.kind` and `BeforeAttemptDecision.action` should become enums.
- **Retry and polling helpers:** bookmark retry and media polling are hand-rolled instead of using p-retry and p-wait-for. They are pacing code, so they were left alone.
- **Lint:** turning on `unicorn/no-array-sort` would keep in-place sorts at 0.
- **Version from source:** `bun src/cli.ts --version` run in a linked worktree reports the main checkout's sha.
- **Outside this repo:**
  - feed-frontier's SKILL.md still says `pnpm build`.
  - The codex and cursor bird-cli ports are not linked.
  - The knowledge-base twitter AGENTS.md omits bookmarks.
  - A possible 64 KB truncation in the capture stdout pipe is unchecked.
- **CI:** the GitHub workflow has never run on this fork.
