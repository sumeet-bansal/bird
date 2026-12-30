# bird

`bird` is a command-line client for X (Twitter). It reads tweets, threads, timelines, searches, bookmarks, likes, lists, profiles, follow graphs, news, and Direct Messages, and can post, reply, follow, unfollow, like, unlike, and remove bookmarks. It talks to X's undocumented web GraphQL API with the cookies of a logged-in browser session, so every call runs as that account. It is a fork of [rymalia/bird](https://github.com/rymalia/bird), built from source into a single compiled binary.

X can change endpoints, query IDs, and anti-bot behavior at any time, so any command can break without notice. Posting from it gets an account blocked quickly; the CLI is for reading.

## Usage

```bash
bird whoami                                    # which account the cookies belong to
bird check                                     # which credentials were found, and where

bird read https://x.com/user/status/1234567890123456789
bird 1234567890123456789 --json                # shorthand for read
bird thread 1234567890123456789 --author-chain --json
bird replies 1234567890123456789 --max-pages 3 --json

bird search "from:a OR from:b -filter:replies" -n 40 --json
bird mentions --user @handle -n 5
bird user-tweets @handle -n 50 --json
bird profile @handle --json
bird about @handle

bird home -n 20                                # For You; --following for the Following feed
bird likes --all --max-pages 5 --json
bird bookmarks --folder-id 123456789123456789 -n 5
bird bookmarks --all --include-parent --json
bird unbookmark 1234567890123456789
bird like 1234567890123456789
bird unlike 1234567890123456789

bird lists --member-of
bird list-timeline https://x.com/i/lists/1234567890 --max-pages 3 --json
bird following --all --count 100 --max-pages 5 --json
bird followers --user 12345678 -n 10

bird dms -n 20                                 # read-only; never marks messages read
bird dm @handle -n 20

bird news --ai-only --with-tweets -n 10        # alias: trending

bird capture-page likes --user-id 12345678 --count 20 --capture-dir ./captures --request-id task-1
bird capture-page detail --tweet-id 1234567890123456789 --capture-dir ./captures --request-id task-2

bird query-ids --fresh                         # re-scrape GraphQL query IDs; exits 1 when none are found, leaving the cache as it was
```

`bird help <command>` and `bird <command> --help` list every flag. The commands:

| Command | What it does |
| --- | --- |
| `read`, `replies`, `thread` | One tweet, its replies, or its conversation. `thread` filters with `--author-chain` (the author's connected self-replies), `--author-only`, `--rooted-thread` (root through the focal tweet and its descendants), and `--thread-meta` (adds `isThread`, `threadPosition`, `hasSelfReplies`, `threadRootId`). |
| `search`, `mentions` | `SearchTimeline` results, 20 tweets a page. |
| `user-tweets`, `profile`, `about` | A profile timeline, the full profile, and the account's origin and location details. |
| `home` | The For You or Following feed. |
| `likes`, `bookmarks` | The account's likes and bookmarks (optionally one bookmark folder, with thread-expansion flags). |
| `like`, `unlike`, `unbookmark` | Likes each tweet given, or removes its like or its bookmark, one request a tweet. A tweet X took prints one line (`Liked <id>`); any other prints `Failed to like <id>: <why>`, `Failed to unlike <id>: <why>` or `Failed to remove bookmark for <id>: <why>` on stderr. The exit code is `0` only when X took every one. Liking a tweet already liked, or unliking one that isn't, counts as taken; an answer that names neither a result nor an error counts as failed. |
| `lists`, `list-timeline` | Owned or member-of lists, and a list's timeline. |
| `following`, `followers`, `follow`, `unfollow` | The follow graph of the account or of `--user <id>`, and follow changes. |
| `dms`, `dm` | The DM inbox and one conversation, oldest message first, paged backward with `--cursor`. |
| `news` | Items from the Explore tabs (For You, News, Sports, Entertainment by default; `--trending-only` and per-tab flags select others), deduplicated by headline. |
| `tweet`, `reply` | Posts through GraphQL `CreateTweet`, falling back to the legacy `statuses/update.json` endpoint on error 226. `--media` attaches up to 4 images or GIFs, or 1 video, each with an optional `--alt`. |
| `capture-page` | One raw `Likes`, `Bookmarks`, or `TweetDetail` page, written to a capture directory for archive integrations (below). |
| `query-ids`, `whoami`, `check` | GraphQL query-ID cache, the logged-in account, and credential sources. |

Paging: `--all` follows cursors to the end, `--cursor` resumes from a previous page, and `--max-pages N` caps the run. `--max-pages` needs `--all` or `--cursor` on `search`, `likes`, and `bookmarks`, needs `--all` on `following` and `followers`, and implies `--all` on `list-timeline`.

## Output

- Default output is human-readable; `--plain` drops emoji and color for stable script output.
- `--json` prints tweet objects (`id`, `text`, `author {username, name}`, `authorId`, `createdAt`, `replyCount`, `retweetCount`, `likeCount`, `conversationId`, `inReplyToStatusId`, and when present `lang` (Twitter's detected language: a BCP 47 code, or `und`, `zxx` or `qme` for none), `isTranslatable` (whether Twitter offers the signed-in account a Translate button, so false in the account's own language), `bookmarkedAt` (`bookmarks` only: when the account saved the tweet, ISO 8601, decoded from the timeline entry's sort index; quoted, parent and thread-context tweets don't carry it, and the human-readable output prints it as `Bookmarked:`), `quotedTweet`, `media`, `article`), user objects, list objects, or news items. Tweet-list commands print a bare array, or `{ tweets, nextCursor }` when `--all`, `--cursor`, or `--max-pages` is set or `user-tweets -n` exceeds 20; `read` prints one tweet object; paginated `following` and `followers` print `{ users, nextCursor }`.
- `--json-full` adds the raw API payload under `_raw` on tweet commands.
- When `read --json` or `read --json-full` fails, stdout carries one error object, `{ "error": { "kind", "reason", "status", "message" } }` (`reason` and `status` are `null` when absent), stderr keeps the human message, and the exit code is `1`. `not_found` comes only from an explicit verdict; anything ambiguous falls into a retryable kind:

  | `kind` | Meaning | Retry? |
  | --- | --- | --- |
  | `not_found` | Twitter says the tweet doesn't exist (`reason` `Deleted` or `Missing`) | No |
  | `unavailable` | Twitter withholds it from this account without saying it was deleted; `reason` is `Suspended`, `Protected`, `Withheld`, `Tombstone` (any other tombstone), or Twitter's own label (`Unavailable` when it gives none) | No |
  | `rate_limited` | HTTP 429, error code 88, or a quota pause | Later |
  | `transient` | 5xx, timeout or network error (`Network`), a stale query ID (`QueryIdNotFound`), a 403 with a non-auth code, other GraphQL errors | Yes |
  | `parse` | The response had an unexpected shape | Yes |
  | `auth` | Missing, expired or rejected credentials: 401, an auth error code, or a 403 without a code | Fix credentials |

  A 429, 401 or 404 decides by its status alone. For a 403, a 5xx, or a 200 whose errors left no usable tweet, a GraphQL error code decides: 88 is `rate_limited` and the auth codes (32, 89, 239, 326, 353) are `auth`, and on a 200 those two outrank a tombstone or unavailable result. Other GraphQL errors beside a tombstone leave its verdict standing.
- `read` returns the full text of Notes and Articles.
- Paid ads are dropped from parsed timelines.
- A timeline entry that doesn't match the shared GraphQL schemas is skipped, with one stderr warning naming the failing field paths (never their values); the rest of the page still parses. The same holds for a `news` entry or module item and a `dms` or `dm` message, user, or conversation, whose warning never names its id.
- A successful response whose body doesn't match its schema as a whole fails its request with an error naming the operation and the failing field paths (never their values); some reads then try another query ID or endpoint, a command left without a usable response exits `1`, and a lookup that only adds to a result, such as one `news` tab or the article text `read` fetches separately, is skipped instead.
- Exit codes: `0` success, `1` runtime error or invalid usage; some commands exit `2` for an invalid flag value. `capture-page`'s exits are under Raw page capture.

### Raw page capture

`capture-page` fetches exactly one GraphQL page, writes each HTTP attempt as an append-only `capture-<attemptId>.json` (the unmodified response body plus allowlisted quota, retry, and content headers; never cookies or authorization headers), and prints one JSON manifest to stdout: `schemaVersion`, `requestId`, `operation`, `outcome` (`ok`, `paused`, `error`), `responses`, `attemptCount`, `finalResponse` (the last response's file), and on failure `error`, `errorKind`, `retryAt`. Diagnostics go to stderr. It exits `0` on `ok`, `1` on `error` or invalid usage, and `2` on `paused`; a 429 or quota signal pauses with a `retryAt` rather than retrying.

### Response archive

Every API response except DMs and account settings, whichever command fetched it, is also saved as one gzip file at `~/.local/share/bird/archive/YYYY/MM/DD/<time>-<operation>-<id>.json.gz`, holding `archivedAt`, `method`, `url`, `status`, `rateLimit`, and the raw `body` as a string. Request headers are never stored, and a failed save warns on stderr without failing the command. `BIRD_ARCHIVE_DIR` moves the archive; `off` disables it.

## Credentials and config

Credentials resolve in this order: `--auth-token` and `--ct0`; the `AUTH_TOKEN` and `CT0` environment variables (or `TWITTER_AUTH_TOKEN`, `TWITTER_CT0`); then browser cookies from Safari, Chrome, or Firefox, in the order `--cookie-source` gives. Chromium variants such as Brave and Arc read from a profile directory or cookie database passed with `--chrome-profile-dir`; Brave's keychain entry is supported.

Settings come from CLI flags, then environment variables (`BIRD_TIMEOUT_MS`, `BIRD_COOKIE_TIMEOUT_MS`, `BIRD_QUOTE_DEPTH`), then `./.birdrc.json5`, then `~/.config/bird/config.json5`:

```json5
{
  cookieSource: ["chrome"],
  chromeProfile: "Default",
  cookieTimeoutMs: 30000,
  timeoutMs: 20000,
  quoteDepth: 1,
}
```

## Query IDs and feature flags

X addresses each GraphQL operation by a rotating query ID baked into its web bundles. A baseline map ships in `src/lib/query-ids.json`; at runtime `bird` scrapes the current IDs into `~/.config/bird/query-ids-cache.json` (`BIRD_QUERY_IDS_CACHE` moves it). Discovery reads the logged-in `x.com/home` page, sending the cookie to that page only and following no redirect, then scans its bundles and the lazy chunks its webpack runtime lists; without credentials, or when that page yields no bundles, it falls back to the logged-out pages, which serve a client without most of bird's operations. One 20-second deadline covers every fetch of a run, and a run merges what it found over the cache file, so an ID it missed survives. The cache lives 24 hours: the first read after it goes stale runs one refresh (except in `capture-page`, whose pause gate comes first; it refreshes on a 404), shared across processes by a lock file beside the cache; failed runs back off 1, 6, then 24 hours (`query-ids-cache.refresh-state.json`), each process checks at most once an hour, and `BIRD_QUERY_IDS_AUTO_REFRESH=0` turns this off. An operation missing from the cache reads with the baseline ID. A 404 forces one refresh and a retry, and several operations also rotate through known fallback IDs. When X rejects a request for missing feature flags (error 336), `bird` saves the flags it names as runtime overrides and retries, at most twice.

## Limits

X advertises a request limit per endpoint per 15-minute window (for example `UserTweets` 50, `SearchTimeline` 187, `TweetDetail` 300, `HomeTimeline` 500), and each archived response records the live values. A command can cost several requests: `user-tweets` looks up the handle on every call, and every page is a request. A search query is capped at 512 characters.

## Architecture

```mermaid
flowchart LR
  CLI["src/cli.ts + src/cli/program.ts"] --> Cmds["src/commands/*"]
  Cmds --> Client["TwitterClient (src/lib/twitter-client*.ts)"]
  Client --> Fetch["fetchWithTimeout"]
  Fetch --> X["x.com GraphQL / v1.1"]
  Fetch --> Archive["response archive"]
  Client --> Parse["tweet-mapping, timeline-instructions: mapTweetResult, parseTweetsFromInstructions"]
  Cmds --> Out["src/lib/output.ts"]
  Cmds --> Capture["capture-page: capture files + manifest"]
```

The entry point parses arguments and builds the command program; each command resolves credentials and calls `TwitterClient`, which is composed from one module per API area (timelines, search, users, lists, posting, DMs, and so on). Every API request goes through one fetch method that applies the timeout and archives the response. Shared parsers decode each timeline entry with the zod schemas in `src/lib/graphql-schemas.ts` and turn them into tweet and user objects, and the output module renders them as text or JSON. `capture-page` bypasses parsing and persists raw pages for the knowledge-base Twitter integration, which runs the binary as a subprocess.
