# Side-project standards

## Status

**Accepted** for D1–D4, D7, D9. **Open** for D5, D6, D8, D10, which wait for the operator's ruling.

## Context

The repository started as a fork of an npm-published CLI: a pnpm + Node + vitest + biome toolchain, an npm package and library surface built into `dist/`, a GitHub Pages site, and an npm/Homebrew release process. Its only consumer is the compiled binary at `~/Projects/bird/bird`, symlinked from `~/.local/bin/bird`, which scheduled jobs and the knowledge-base Twitter integration run as a subprocess. No package or `dist/` consumer exists. The repository adopts the side-project standard (`side-project-guidelines`): bun, zod at every boundary, oxlint and oxfmt, string-enum discriminants with exhaustive switches, immutable transforms, and docs that describe the present.

## Decisions

- **D1. Drop the npm package, `dist/` build, library surface, and Node engines.** The compiled binary is the one artifact. `build` compiles `src/cli.ts`; nothing emits JavaScript. Alternative weighed: keep the library export for a future consumer. Rejected because none exists, and the surface would keep every internal type public.
- **D2. Delete the `docs/` GitHub Pages site and `releasing.md`.** They describe the upstream project's site and npm/Homebrew releases, neither of which this fork has.
- **D3. Keep `CHANGELOG.md`; fold `session-notes/` into a decision record and delete it.** The one session note held a product decision, now `2026-02-24-thread-filter-flags.md`; the rest was session log.
- **D4. Rename the package `bird` and mark it private.** The upstream install instructions are gone; the `upstream` remote (`rymalia/bird`) stays for pulling fixes.
- **D7. Drop vitest coverage thresholds.** Tests run under `bun test`, which has no equivalent gate wired here; behavior coverage is judged per change, per the testing standard.
- **D9. Keep `.js` extensions on relative imports.** Bundler resolution accepts them, and removing them is churn across every file with no behavior change.

## Open decisions

- **D5. Replace the `success: true | false` result objects with an outcome enum.** The pattern appears 172 times across 19 files in `src`. The standard's "discriminants are string enums" rule points to an enum, but every command and test reads `success`, so the change is wide. Options: (a) migrate every client result to `{ outcome: Outcome.Ok | … }` with exhaustive switches at the commands; (b) keep `success` as a boolean discriminant on the result union, which TypeScript already narrows. Recommendation: (b) for two-way results, (a) only where a third outcome exists (as `capture-page` already has).
- **D6. Replace the mixin chain with composition and a transport seam.** `TwitterClient` is a 15-deep mixin chain held together by an `AbstractConstructor` cast, and 35 test files stub the global `fetch` directly (131 assignments) because no injectable transport exists. Options: (a) one `TwitterTransport` interface injected into the client, with per-area modules taking it by composition, and tests moved to a mock transport; (b) keep the mixins and add only the transport seam; (c) leave both. Recommendation: (b) first, since it removes the global-fetch stubbing at low risk; (a) after, as its own change.
- **D8. Keep or remove `default` branches in switches over open API string sets.** Two switches in `src/lib/content-state.ts` (Draft.js block and entity types in article rendering) have `default` branches because X can send types the code has never seen. The standard forbids defaults on closed sets; these sets are open. Options: (a) keep the defaults, documented as open-set handling; (b) parse the type into a closed enum with an `Unknown` member at the schema boundary, then switch exhaustively. Recommendation: (b). The article schemas now exist (`src/lib/graphql-schemas.ts`), so (b) is a parse of `type` into the enum there.
- **D10. Move the pacing sleeps to `Bun.sleep`.** The sleeps whose durations come from flags or headers (`--min-delay-ms` in `capture-gate.ts`, `--delay` pagination and media `check_after_secs` polling through the client's `sleep`, and the bookmarks `Retry-After` backoff) share one `setTimeout`-based helper, `src/lib/sleep.ts`; fixed waits use `Bun.sleep`. The two differ only at the edges: `setTimeout` fires after 1 ms for a duration above 2^31−1 ms (about 24.8 days), at or below 0, or NaN, and warns for the overflow, negative, and NaN cases; `Bun.sleep` waits the full time above the limit and resolves at once, without a warning, at or below 0 or for NaN. These sleeps are pause and rate behavior, which the knowledge-base sync paces itself on, so they stayed as they were. Options: (a) switch them to `Bun.sleep`, honoring a month-long `Retry-After` instead of retrying after 1 ms; (b) keep the helper. Recommendation: (a); only those edge durations change, and the new behavior is the intended one.
