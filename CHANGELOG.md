# Changelog

## 0.14.0 — 2027-01-01

### Added
- `bird read-many`: reads many tweets by ID or URL, one request for each 100. Its JSON lists the tweets in the order asked and names each ID that gave none, with why.

## 0.13.0 — 2027-01-01

### Added
- `bird sync grok`: stores the account's chats with Grok inside X, one file each in `grok/`, and the posts they are about. It reads grok.com with a temporary key from X that bird never stores, once a day at most, under a cap of its own of 100 requests. `sync.grok` in the config turns it on; `--status` shows its chats, runs and requests.

## 0.12.0 — 2027-01-01

### Added
- The end of a lock: bird finds out by itself when a lock is over. A command that uses the account's session first asks for one page of For You, at most once in five minutes, and goes on with its own work once the page comes without an error. `halt.nextCheckAt` in `bird sync --status` gives the time of the next check.

### Changed
- An authentication error beside a lock error, or after a lock, leaves the halt to a person.
- A settings page that says the account is locked, without a redirect to `/account/access`, sets no halt.

## 0.11.0 — 2026-12-30

### Added
- `bird sync`: collects the account's likes and bookmarks, with their context, into the local store under a rolling cap of 300 logged-in requests per 24 hours, at most 60 in any hour. It sends nothing while all bird commands together sent 5,500 or more in the last 24 hours. Forms: `<tweet-id-or-url>`, `--status`, `--dry-run`, `--rebuild`, `--resume`. One JSON outcome per run, each with its own exit code.
- `bird sync timelines`: records what the For You and Following pages show, up to three pages of each, in `timelines/`, with its own lock and its own cap of 1,200 requests per 24 hours. `sync.timelines` in the config turns it on: `true` reads both pages every 30 minutes, and `{ forYou, following }` gives each its own minutes.
- `bird home --synced`: prints the last read `bird sync timelines` made and asks X for nothing, with `readAt` and `position` on each tweet; `--since <time>` prints every read after a time. Exits `7` when the last read is stale. On a machine whose config doesn't turn `sync.timelines` on, it fetches as `bird home` does.
- The collections ledger in `collections/`, and the rule for when a save counts as removed.
- The index, `index.sqlite`: tweets, users, context, follows and full-text search, built from the archive and the ledger.
- The halt: a locked account or a rejected session stops every logged-in command, with exit code `5`, until a person runs `bird sync --resume`.
- The request record in `requests/`: every logged-in request by any command, recorded before it is sent. A command that can't record a request doesn't send it.
- `storeDir` and `sync` in the config file.

### Changed
- `whoami`, and every command that looks up the account's own id, asks the settings page first, which takes one request where the API URLs answer with a 404.
- `news` gives the last failed tab and its error when no Explore tab could be read, in place of "No news items found", and when only some could it prints their items, names the others on stderr and exits `1`.
- Every timeline command prints tweets whose author limits who can reply. They were left out.
- `read` prints a tweet whose author limits who can reply. It failed, saying the tweet could not be parsed.
- `--timeout` covers the whole response, not only its headers.
- A config file that exists but can't be read or parsed, or whose `storeDir`, `sync.dailyRequests`, `sync.accountDailyRequests` or `sync.timelines` can't be used, is an error for every command that uses the store or the session.
- The response archive lives in the store that `storeDir` in the config file names. `BIRD_ARCHIVE_DIR` moves the archive alone, takes an absolute path or one from `~/`, and has no `off`; any other value is an error. `bird sync` refuses to write the store while it is set.

## 0.10.1 — 2026-10-31

### Added
- Response archive: every Twitter response is also saved under `~/.local/share/bird/archive/`, except DMs and account settings. `BIRD_ARCHIVE_DIR` moves it, or disables it with `off`.

### Changed
- Paid ads no longer appear in parsed timelines. The raw archive and `capture-page` still hold them.

## 0.10.0 — 2026-07-27

### Added
- `dms` and `dm <conversation-id-or-@handle>` commands — read-only Direct Message inbox and conversation views via the 1.1 DM endpoints, with typed output, handle resolution, media URLs, and backward cursor pagination. Strictly GET-only: the mark-read endpoint is never called, so reading DMs from the CLI does not clear unread state.
- Automatic healing of X's "features cannot be null" (error 336) responses: missing feature flags are parsed from the error, persisted as runtime feature overrides, and the request retried (max 2 attempts, no-progress guard). Wired into likes, following, followers, and profile lookups.

### Changed
- The query-ID operation inventory is consolidated: `bird query-ids --fresh` and the build-time updater both derive from the canonical `TARGET_QUERY_ID_OPERATIONS` (previously each kept its own stale subset), and the user-id lookup routes through runtime query-ID discovery instead of hardcoded IDs.
- `getUserProfile` now fails fast on non-404 HTTP errors instead of retrying other query-ID candidates, matching the other timeline operations and letting feature-heal see the error.

## 0.9.0 — 2026-07-24

### Added
- `profile <username>` command — full user profile lookup (bio, follower/following/tweet counts, location, website, join date, verified flag) via `UserByScreenName`, with `--json` output. Extends `TwitterUser` with `tweetsCount`, `location`, and `websiteUrl`.
- `UserByScreenName` added to the query-ID inventory (`FALLBACK_QUERY_IDS`), so the profile lookup participates in runtime query-ID discovery and `bird query-ids --fresh` instead of relying solely on hardcoded IDs.

### Tests
- Client tests for `getUserProfile` (full mapping, `core`/`avatar` fallbacks, unavailable user, HTTP errors, invalid handle).
- Command tests for `bird profile` (JSON output, formatted output, failure exit).

## 0.8.1 — 2026-02-24

### Added
- `thread` command now supports `--author-chain`, `--author-only`, `--rooted-thread`, and `--thread-meta` filter flags — bringing thread output filtering to parity with bookmarks. Filters run in the CLI layer after all pages are collected, keeping `getThread()` as a pure data fetcher.

### Tests
- Backfilled unit tests for `filterAuthorChain` (edge cases), `filterAuthorOnly`, and `addThreadMetadata` (all 4 `threadPosition` values).
- Added integration tests for all thread filter flags, conflict warnings, and focal-tweet-not-found edge case.
- Added help output test verifying new flags appear in `bird thread --help`.

## 0.8.0 — 2026-01-19

### Added
- `bookmarks` thread expansion controls (`--expand-root-only`, `--author-chain`, `--author-only`, `--full-chain-only`, `--include-ancestor-branches`, `--include-parent`, `--thread-meta`, `--sort-chronological`) for richer context exports (#55) — thanks @kkretschmer2.
- `--chrome-profile-dir` to point at Chromium profile directories or cookie DB files (Arc/Brave/etc) for cookie extraction (#16) — thanks @tekumara.
- `about` command to report account origin/location metadata (#51) — thanks @pjtf93.
- `follow`/`unfollow` commands to manage follows (#54) — thanks @citizenlee.
- Twitter client now supports like/unlike/retweet/unretweet/bookmark via the engagement mixin (#53) — thanks @the-vampiire.

### Fixed
- `bookmarks` expanded JSON now preserves pagination `nextCursor`, and full-chain filtering only includes ancestor branches when requested.
- Follow/unfollow REST fallback now supports cursor pagination for followers/following (#54).
- About account live coverage now verifies data extraction paths (#51) — thanks @pjtf93.

### Tests
- Live tests now exercise engagement mutations (opt-in) (#53) — thanks @the-vampiire.

## 0.7.0 — 2026-01-12

### Added
- `home` command for the "For You" and "Following" home timelines (#31) — thanks @odysseus0.
- `news`/`trending` command for Explore tabs with AI-curated headlines (#39) — thanks @aavetis.
- `user-tweets` command to fetch a user's profile timeline (#34) — thanks @crcatala.
- `replies` and `thread` now support pagination (`--all`, `--max-pages`, `--cursor`, `--delay`) (#35) — thanks @crcatala.
- `search` now supports pagination (`--all`, `--max-pages`, `--cursor`) (#42) — thanks @pjtf93.
- `likes` now supports pagination (`--all`, `--max-pages`, `--cursor`) (#44) — thanks @jsholmes.
- `list-timeline` now supports pagination (`--all`, `--max-pages`, `--cursor`) (#30) — thanks @zheli.
- Rich text output now shows article previews, quoted tweets, and media links (#32) — thanks @odysseus0.
- Long-form article tweets now render rich Draft.js content blocks/entities (#36) — thanks @crcatala.

### Changed
- Library typing: `SearchResult` is now a discriminated union (so `error` only exists when `success: false`).

### Fixed
- Lists GraphQL feature flags updated to prevent 400s (#27) — thanks @zheli.
- Lists feature overrides now scope new GraphQL flags correctly (#50) — thanks @ryanh-ai.
- Tweet detail parsing now tolerates partial GraphQL errors when usable data exists (#48) — thanks @jsholmes.
- News output now respects `--tweets-per-item`, keeps unique IDs, and parses non-add entry instructions (#39) — thanks @aavetis.
- Following/followers pagination now guards repeat cursors and standardizes JSON output (#28) — thanks @malpern.
- Likes pagination now follows cursors and avoids stalling on duplicate pages (#12) — thanks @titouv.
- macOS cookie extraction now supports Brave keychain storage (#40) — thanks @gakonst.
- Terminal hyperlinks now sanitize control characters before emitting OSC 8 sequences (#29) — thanks @mafulafunk.
- `pnpm run build:dist` now succeeds after tightening JSON/pagination option typing in tweet output commands.

### Tests
- Following: split following/likes tests + cover cursor handling (#33) — thanks @VACInc.

## 0.6.0 — 2026-01-05

### Added
- Bookmark exports now support pagination (`--all`, `--max-pages`) with retries (#15) — thanks @Nano1337.
- `lists` + `list-timeline` commands for Twitter Lists (#21) — thanks @harperreed
- Tweet JSON output now includes media items (photos, videos, GIFs) (#14) — thanks @Hormold
- Bookmarks can resume pagination from a cursor (#26) — thanks @leonho
- `unbookmark` command to remove bookmarked tweets (#22) — thanks @mbelinky.

### Changed
- Feature flags can be overridden at runtime via `features.json` (refreshable via `query-ids`).

### Fixed
- GraphQL feature flags now include `post_ctas_fetch_enabled` to avoid 400s (#38) — thanks @philipp-spiess.

## 0.5.1 — 2026-01-01

### Changed
- `bird --help` now includes explicit “Shortcuts” and “JSON Output” sections (documents `bird <tweet-id-or-url>` shorthand + `--json`).
- Release docs now include explicit npm publish verification steps.

### Fixed
- `pnpm bird --help` now works (dev script runs the CLI entrypoint, not the library entrypoint).
- `following`/`followers` now fall back to internal v1.1 REST endpoints when GraphQL returns `404`.

### Tests
- Add root help output regression test.
- Add opt-in live CLI test suite (real GraphQL calls; skipped by default; gated via `BIRD_LIVE=1`).

## 0.5.0 — 2026-01-01

### Added
- `likes` command to list your liked tweets (thanks @swairshah).
- Quoted tweet data in JSON output + `--quote-depth` (thanks @alexknowshtml).
- `following`/`followers` commands to list users (thanks @lockmeister).

### Changed
- Query ID updater now tracks the Likes GraphQL operation.
- Query ID updater now tracks Following/Followers GraphQL operations.
- Query ID updater now tracks BookmarkFolderTimeline and keeps bookmark query IDs seeded.
- `following`/`followers` JSON user fields are now camelCase (`followersCount`, `followingCount`, `isBlueVerified`, `profileImageUrl`, `createdAt`).
- Cookie extraction timeout is now configurable (default 30s on macOS) via `--cookie-timeout` / `BIRD_COOKIE_TIMEOUT_MS` (thanks @tylerseymour).
- Search now paginates beyond 20 results when using `-n` (thanks @ryanh-ai).
- Library exports are now separated from the CLI entrypoint for easier embedding.

## 0.4.1 — 2025-12-31

### Added
- `bookmarks` command to list your bookmarked tweets.
- `bookmarks --folder-id` to fetch bookmark folders (thanks @tylerseymour).

### Changed
- Cookie extraction now uses `@steipete/sweet-cookie` (drops `sqlite3` CLI + custom browser readers in `bird`).
- Query ID updater now tracks the Bookmarks GraphQL operation.
- Lint rules stricter (block statements, no-negation-else, useConst/useTemplate, top-level regex, import extension enforcement).
- `pnpm lint` now runs both Biome and oxlint (type-aware).

### Tests
- Coverage thresholds raised to 90% statements/lines/functions (80% branches).
- Added targeted Twitter client coverage suites.

## 0.4.0 — 2025-12-26

### Added
- Cookie source selection: `--cookie-source safari|chrome|firefox` (repeatable) + `cookieSource` config (string or array).

### Fixed
- `tweet`/`reply`: fallback to `statuses/update.json` when GraphQL `CreateTweet` returns error 226 (“automated request”).

### Breaking
- Remove `allowSafari`/`allowChrome`/`allowFirefox` config toggles in favor of `cookieSource` ordering.

## 0.3.0 — 2025-12-26

### Added
- Safari cookie extraction (`Cookies.binarycookies`) + `allowSafari` config toggle.

### Changed
- Removed the Sweetistics engine + fallback. `bird` is GraphQL-only.
- Browser cookie fallback order: Safari → Chrome → Firefox.

### Tests
- Enforce coverage thresholds (>= 70% statements/branches/functions/lines) + expand unit coverage for version/output/Twitter client branches.

## 0.2.0 — 2025-12-26

### Added
- Output controls: `--plain`, `--no-emoji`, `--no-color` (respects `NO_COLOR`).
- `help` command: `bird help <command>`.
- Runtime GraphQL query ID refresh: `bird query-ids --fresh` (cached on disk; auto-retry on 404; override cache via `BIRD_QUERY_IDS_CACHE`).
- GraphQL media uploads via `--media` (up to 4 images/GIFs, or 1 video).

### Fixed
- CLI `--version`: read version from `package.json`/`VERSION` (no hardcoded string) + append git sha when available.

### Changed
- `mentions`: no hardcoded user; defaults to authenticated user or accepts `--user @handle`.
- GraphQL query ID updater: correctly pairs `operationName` ↔ `queryId` (CreateTweet/CreateRetweet/etc).
- `build:dist`: copies `src/lib/query-ids.json` into `dist/lib/query-ids.json` (keeps `dist/` in sync).
- `--engine graphql`: strict GraphQL-only (disables Sweetistics fallback).

## 0.1.1 — 2025-12-26

### Changed
- Engine default now `auto` (GraphQL primary; Sweetistics only on fallback when configured).

### Tests
- Add engine resolution tests for auto/default behavior.

### Fixed
- GraphQL read: rotate TweetDetail query IDs with fallback to avoid 404s.

## 0.1.0 — 2025-12-20

### Added
- CLI commands: `tweet`, `reply`, `read`, `replies`, `thread`, `search`, `mentions`, `whoami`, `check`.
- URL/ID shorthand for `read`, plus `--json` output where supported.
- GraphQL engine with cookie auth from Firefox/Chrome/env/flags (macOS browsers).
- Sweetistics engine (API key) with automatic fallback when configured.
- Media uploads via Sweetistics with per-item alt text (images or single video).
- Long-form Notes and Articles extraction for full text output.
- Thread + reply fetching with full conversation parsing.
- Search + mentions via GraphQL (latest timeline).
- JSON5 config files (`~/.config/bird/config.json5`, `./.birdrc.json5`) with engine defaults, profiles, allowChrome/allowFirefox, and timeoutMs.
- Request timeouts (`--timeout`, `timeoutMs`) for GraphQL and Sweetistics calls.
- Bun-compiled standalone binary via `pnpm run build`.
- Query ID refresh helper: `pnpm run graphql:update`.
