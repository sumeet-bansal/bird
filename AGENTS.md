# bird: working on the code

`README.md` is the product contract: what each command does and prints, and the architecture in brief. Change behavior there first, then make the code match. The repo follows the `side-project-guidelines` skill; load it before writing or reviewing code here. Reasons behind product and architecture choices live in `decisions/`; a decision whose Status is Open waits for the operator's ruling, so don't implement it.

## The live binary

`~/Projects/bird/bird` (gitignored, in the main checkout) is the binary `~/.local/bin/bird` points to. Scheduled jobs and the knowledge-base Twitter sync run it continuously, so a broken build there breaks them on their next call. Never compile onto it; a bare `bun run build` in the main checkout does. A change reaches it only by this swap, run from a clean checkout or worktree at the commit, with every path absolute:

1. Run `bun run check`, then compile to a staging path on the same filesystem: `BIRD_OUTFILE=$HOME/Projects/bird/.tmp-bin/bird-new bun run build`. Stop if either fails.
2. Smoke the staged binary. `--version` must print the sha from `git rev-parse --short=8 HEAD`, and `whoami` must exit `0`. Then run `capture-page detail --tweet-id 20` and `capture-page bookmarks --count 5`. Give each capture its own scratch `--capture-dir` and a unique `--request-id`, and save its stdout to a file and its exit status. These make live reads on the operator's account; run them only for a swap.
3. Stop the swap unless both captures exit `0` with `outcome` `ok` and each validates against the knowledge-base schemas:
   ```bash
   cd ~/workspace/knowledge-base/integrations/twitter && bun -e '
   import { CaptureManifestSchema, CapturedResponseSchema } from "./src/schemas";
   const [manifest, dir] = process.argv.slice(1);
   const m = CaptureManifestSchema.parse(await Bun.file(manifest).json());
   if (m.responses.length === 0) throw new Error("manifest lists no responses");
   for (const name of m.responses) {
     const r = CapturedResponseSchema.parse(await Bun.file(`${dir}/${name}`).json());
     if (r.requestId !== m.requestId) throw new Error(`${name}: requestId ${r.requestId}`);
   }
   console.log(m.outcome)' <stdout-file> <capture-dir>
   ```
   `bun run check` covers the `paused` and `error` exits.
4. Copy the live binary aside: `cp -p ~/Projects/bird/bird ~/Projects/bird/.tmp-bin/bird-<sha>.bak`, taking `<sha>` from the parentheses in `~/Projects/bird/bird --version`, or a timestamp when it prints none. Stop if the copy fails. Then run `mv ~/Projects/bird/.tmp-bin/bird-new ~/Projects/bird/bird`. `mv` within one filesystem is an atomic rename, so a running job never sees a partial file. Confirm `~/.local/bin/bird --version` prints the new sha.
5. To roll back, `cp -p` the backup to `~/Projects/bird/.tmp-bin/bird-new` and repeat the `mv`. Keep only the newest `bird-*.bak`.

## Contracts outside this repo

- **`capture-page`**: knowledge-base `integrations/twitter/src/transport.ts` spawns it per request, parses its stdout manifest with `CaptureManifestSchema`, and, when stdout doesn't parse, adopts `capture-*.json` files by `requestId` with `CapturedResponseSchema` (both in `src/schemas.ts`). Change those shapes only together with that integration. Exit codes are the README's.
- **Pause, quota, and rate behavior** (`capture-gate.ts`, which holds attempt budgets, delays, and quota-exhausted pauses; the 429 pause in `twitter-client-page-request.ts`, timed by `retry-at.ts`; `--not-before`, `--min-delay-ms`, `--max-attempts`): the knowledge-base sync paces itself on it. Changing it is the operator's call.
- **Tweet output and `--version`**: the `feed-frontier` and `kestrel-security-feed` skills' scheduled runs zod-parse `--json-full` tweet output, `_raw` fields included (`~/.claude/skills/<skill>/src/twitter.ts`). `feed-frontier`'s `src/sources.ts` also parses `following --all --json` and the `major.minor.patch` prefix of `--version` to decide whether home timelines are ad-free. The shapes are in `README.md` → Output; change them only together with those parsers.
- **The response archive** (`response-archive.ts`): the `bird-cli` skill and ad-hoc queries read the layout and fields in `README.md` → Response archive; keep them.

## Code map

Start with `README.md` → Architecture. What it doesn't say:

| Path                                                                                                                                                         | Owns                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/lib/twitter-client-base.ts`, `query-id-sequence.ts`                                                                                                     | `fetchWithTimeout`, the one path for X API requests, which archives every response except DMs and account settings; the error-336 feature-flag retry loop (`withFeatureHeal`); `withRefreshedQueryIdsOn404`, which refreshes the query IDs and reruns an attempt once after a 404. Reads with fallback IDs run `tryQueryIdCandidates` (`query-id-sequence.ts`) inside it, over a list from `getQueryIdCandidates` (Bookmarks: `capture-page-requests.ts`). Single-ID mutations use `postGraphqlMutation`, which falls back to the generic GraphQL URL. `capture-page` (all three operations) and the ordinary `TweetDetail` and `Likes` reads run their own candidate and refresh loop in `captureGraphqlPage` |
| `src/lib/decode.ts`, `src/lib/*-schemas.ts`, inline schemas in `twitter-client-{dm,lists,news,search,tweet-detail}.ts`                                       | zod validation of the JSON responses bird acts on; write-result schemas live in `mutation-schemas.ts`, apart from the shared node schemas. `captureGraphqlPage` reads `errors` and instructions from the parsed envelope without a schema, and the `read`, `thread`, `replies`, and `likes` readers decode the envelope it returns. Before changing a schema, read `decisions/2026-12-25-schema-mismatches.md` → Decision and the `ShapeSchema` and `formatIssuePath` comments in `decode.ts`                                                                                                                                                                                                                  |
| `src/lib/runtime-query-ids.ts`, `twitter-client-constants.ts`                                                                                                | The scraped query-ID cache, whose bundle scraping fetches outside `fetchWithTimeout` and so isn't archived; `discoverQueryIds`, shared with `scripts/update-query-ids.ts`; the stale-cache refresh `getQueryId` triggers, whose lock and backoff files sit beside the cache; the baseline IDs                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `src/lib/tweet-mapping.ts`, `timeline-instructions.ts`, `tweet-read-failure.ts`                                                                              | `mapTweetResult`, which every tweet maps through; `parseTweetsFromInstructions` for tweet timelines and `parseUsersFromInstructions` for user timelines; `read` finds its focal tweet with `findFocalTweet` + `mapTweetResult`, and `tweet-read-failure.ts` classifies a read that yields none                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `src/lib/twitter-client-page-request.ts`, `capture-page-requests.ts`, `retry-at.ts`, `capture-gate.ts`, `capture-persist.ts`, `src/commands/capture-page.ts` | The raw single-page capture transport                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `src/lib/cookies.ts`                                                                                                                                         | Credential resolution through `@steipete/sweet-cookie`, patched for Brave's keychain entry (`patches/`, applied by bun's `patchedDependencies`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

## Checks

```bash
bun install
bun run check                        # typecheck, lint, knip (unused files, exports, dependencies), format:check, test
bun test tests/<file>.test.ts        # one file
bun run format                       # oxfmt --write
bun scripts/check-archive-schemas.ts # after a schema change; --operation <Name>, --per-operation <N>
bun run graphql:update               # rewrite the baseline src/lib/query-ids.json from the live web client, with the signed-in cookies when they resolve
```

`check-archive-schemas.ts` reads only the local archive. It checks a whole body only for operations in its `ENVELOPE_SCHEMAS`, plus the shared tweet, user, and timeline nodes in every body. Register a changed envelope schema there if it's missing, and confirm the archive holds samples of that operation. Output is counts, field paths, and issue codes, never payload values.

`tests/live/` runs the CLI against X on the operator's account, skipped unless `BIRD_LIVE=1` (`bun run test:live` for `live.test.ts`, `bun run test:live:all` for `live-all.test.ts`); run it only when asked, and grep the file for its `BIRD_LIVE_*` overrides first. `bun run check` is the gate before a push; the GitHub workflow has never run on this fork.

## Landing changes

Solo repo: commits land on `main` by fast-forward push, with no PRs. After pushing from a worktree, if the main checkout is clean and on `main`, run `git -C ~/Projects/bird merge --ff-only origin/main`; otherwise leave it and report the stale checkout. The `upstream` remote is `rymalia/bird`; merge from it like any other change, keeping this fork's toolchain and contracts.
