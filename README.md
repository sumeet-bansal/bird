# bird

`bird` is a command-line client for X (Twitter). It reads tweets, threads, timelines, searches, bookmarks, likes, lists, profiles, follow graphs, news, and Direct Messages, and can post, reply, follow, unfollow, like, unlike, and remove bookmarks. It talks to X's undocumented web GraphQL API with the cookies of a logged-in browser session, so every call runs as that account. It is a fork of [rymalia/bird](https://github.com/rymalia/bird), built from source into a single compiled binary.

X can change endpoints, query IDs, and anti-bot behavior at any time, so any command can break without notice. Posting from it gets an account blocked quickly; the CLI is for reading.

## Usage

```bash
bird whoami                                    # which account the cookies belong to
bird check                                     # which credentials were found, and where

bird read https://x.com/user/status/1234567890123456789
bird 1234567890123456789 --json                # shorthand for read
bird read-many 1234567890123456789 1234567890123456790 --json  # one request for each 100
bird thread 1234567890123456789 --author-chain --json
bird replies 1234567890123456789 --max-pages 3 --json

bird search "from:a OR from:b -filter:replies" -n 40 --json
bird mentions --user @handle -n 5
bird user-tweets @handle -n 50 --json
bird profile @handle --json
bird about @handle

bird home -n 20                                # For You; --following for the Following feed
bird home --synced --json                      # the last read `bird sync timelines` made; asks X for nothing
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
| `read-many` | Many tweets by ID or URL, one request for each 100 (Output, below). |
| `search`, `mentions` | `SearchTimeline` results, 20 tweets a page. |
| `user-tweets`, `profile`, `about` | A profile timeline, the full profile, and the account's origin and location details. |
| `home` | The For You or Following feed. `--synced` prints what `bird sync timelines` recorded in place of fetching (The home timelines, below). |
| `likes`, `bookmarks` | The account's likes and bookmarks (optionally one bookmark folder, with thread-expansion flags). |
| `like`, `unlike`, `unbookmark` | Likes each tweet given, or removes its like or its bookmark, one request a tweet. A tweet X took prints one line (`Liked <id>`); any other prints `Failed to like <id>: <why>`, `Failed to unlike <id>: <why>` or `Failed to remove bookmark for <id>: <why>` on stderr. The exit code is `0` only when X took every one. Liking a tweet already liked, or unliking one that isn't, counts as taken; an answer that names neither a result nor an error counts as failed. While the halt is in force (Limits) the command prints the halt instead of a line for each tweet and exits `5`; when an answer sets the halt partway, each tweet after it prints its failure line without being sent. |
| `lists`, `list-timeline` | Owned or member-of lists, and a list's timeline. |
| `following`, `followers`, `follow`, `unfollow` | The follow graph of the account or of `--user <id>`, and follow changes. |
| `dms`, `dm` | The DM inbox and one conversation, oldest message first, paged backward with `--cursor`. |
| `news` | Items from the Explore tabs (For You, News, Sports, Entertainment by default; `--trending-only` and per-tab flags select others), deduplicated by headline. When a tab can't be read, the items of the others still print, a line on stderr names the tab and why, and the exit code is `1`. |
| `tweet`, `reply` | Posts through GraphQL `CreateTweet`, falling back to the legacy `statuses/update.json` endpoint on error 226. `--media` attaches up to 4 images or GIFs, or 1 video, each with an optional `--alt`. |
| `sync` | Collects the account's likes and bookmarks, with their context, into the local store, under a daily request cap; `sync timelines` records what the For You and Following pages show, and `sync grok` stores the account's chats with Grok (Sync, below). |
| `capture-page` | One raw `Likes`, `Bookmarks`, or `TweetDetail` page, written to a capture directory for archive integrations (below). |
| `query-ids`, `whoami`, `check` | GraphQL query-ID cache, the logged-in account, and credential sources. |

Paging: `--all` follows cursors to the end, `--cursor` resumes from a previous page, and `--max-pages N` caps the run. `--max-pages` needs `--all` or `--cursor` on `search`, `likes`, and `bookmarks`, needs `--all` on `following` and `followers`, and implies `--all` on `list-timeline`.

## Output

- Default output is human-readable; `--plain` drops emoji and color for stable script output.
- `--json` prints tweet objects (`id`, `text`, `author {username, name}`, `authorId`, `createdAt`, `replyCount`, `retweetCount`, `likeCount`, `conversationId`, `inReplyToStatusId`, and when present `lang` (Twitter's detected language: a BCP 47 code, or `und`, `zxx` or `qme` for none), `isTranslatable` (whether Twitter offers the signed-in account a Translate button, so false in the account's own language), `bookmarkedAt` (`bookmarks` only: when the account saved the tweet, ISO 8601, decoded from the timeline entry's sort index; quoted, parent and thread-context tweets don't carry it, and the human-readable output prints it as `Bookmarked:`), `readAt` and `position` (`home --synced` only: when the read that showed the tweet finished, ISO 8601, and the tweet's place in it, from 1 with ads left out; the human-readable output prints them as `Read:`), `quotedTweet`, `media`, `article`), user objects, list objects, or news items. Tweet-list commands print a bare array, or `{ tweets, nextCursor }` when `--all`, `--cursor`, or `--max-pages` is set or `user-tweets -n` exceeds 20; `read` prints one tweet object; paginated `following` and `followers` print `{ users, nextCursor }`.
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
- `read-many --json` and `--json-full` print `{ "tweets": [...], "failures": [...] }`. `tweets` holds the same objects `read` prints, `failures` one `{ "id", "kind", "reason", "status", "message" }` for each ID that gave no tweet, with the kinds above; both keep the order the IDs were given in, and a repeated ID is read once. Each failure also goes to stderr. A missing tweet is an answer, so the exit code is `0` when every failure is `not_found` or `unavailable`, and `1` when any other is among them. A request that fails ends the command, and the IDs it asked for and those not asked yet are all listed with its failure. An argument that is no tweet ID or URL exits `1`, with no tweet read.
- `read` returns the full text of Notes and Articles. `read-many` does too where X's answer holds it, but never sends the second request `read` makes for an Article that came with its title alone.
- Paid ads are dropped from parsed timelines.
- A timeline entry that doesn't match the shared GraphQL schemas is skipped, with one stderr warning naming the failing field paths (never their values); the rest of the page still parses. The same holds for a `news` entry or module item and a `dms` or `dm` message, user, or conversation, whose warning never names its id.
- A successful response whose body doesn't match its schema as a whole fails its request with an error naming the operation and the failing field paths (never their values); some reads then try another query ID or endpoint, a command left without a usable response exits `1`, and a lookup that only adds to a result, such as the article text `read` fetches separately, is skipped instead.
- Exit codes: `0` success, `1` runtime error or invalid usage; some commands exit `2` for an invalid flag value. `capture-page`'s exits are under Raw page capture, `sync`'s under Sync, and `home --synced`'s `7` under The home timelines. Every command that uses the account's session exits `5` while the halt is in force, without a request of its own. The two requests the halt lets through are the account check of `bird sync --resume` and the check a command makes after a lock (Limits).

### Raw page capture

`capture-page` fetches exactly one GraphQL page, writes each HTTP attempt as an append-only `capture-<attemptId>.json` (the unmodified response body plus allowlisted quota, retry, and content headers; never cookies or authorization headers), and prints one JSON manifest to stdout: `schemaVersion`, `requestId`, `operation`, `outcome` (`ok`, `paused`, `error`), `responses`, `attemptCount`, `finalResponse` (the last response's file), and on failure `error`, `errorKind`, `retryAt`. Diagnostics go to stderr. It exits `0` on `ok`, `1` on `error` or invalid usage, and `2` on `paused`; a 429 or quota signal pauses with a `retryAt` rather than retrying.

## Sync

`bird sync` keeps a local copy of the account's likes and bookmarks and of the conversations around them. It only reads: no path through it likes, bookmarks, posts, follows or sends a message. `bird sync timelines` and `bird sync grok` are jobs of their own beside it (The home timelines and The chats with Grok, below).

| Form | Does |
| --- | --- |
| `bird sync` | Everything due, inside the request limits. Meant for a job that starts every 3 hours: a run that spends its whole cap of 300 takes about five hours, so one started at the same time the next day still finds most of the cap spent. |
| `bird sync <tweet-id-or-url>` | That tweet's context, now, under the same limits, without making it a save. |
| `bird sync timelines` | One read of For You and one of Following, recorded in the store. |
| `bird sync grok` | The account's chats with Grok that are new or have changed, and the posts they are about, once a day at most. |
| `bird sync --status` | What is stored and pending, each home page's interval, last finished read and last failure, the last 24 hours of requests against each limit (sync's own by operation, `sync timelines`' own, the whole account's, and by operation those that anything but `bird sync` made, where `unreadable` counts requests whose line in the request record can't be read), and the last run's outcome. Each list's `headReadAt` is when its head was last read whole: a run the limits block still ends in `budget`, so a job that watches sync's health reads that time. Requests nothing. |
| `bird sync --dry-run` | What a run started now would request. Requests nothing. |
| `bird sync --rebuild` | Rebuilds the index from the archive and the ledger. Requests nothing. |
| `bird sync --resume` | Clears a halt after one passing account check, at any time. A person runs this after checking the session in the browser; an agent must never run it. |

A run does these in order until its cap is spent or the account reaches its limit:

1. **Checks the account.** One request to the settings page, `x.com/settings/account`, whose HTML names the signed-in account: the session must be valid and belong to the account the store was started with. A lock or a rejected session halts; a network failure or an unclear answer ends the run without halting.
2. **Reads the heads of Bookmarks and Likes**, down through three consecutive pages of saves the ledger already holds, because an unknown save can sit beneath known ones. The Bookmarks read always goes on through the last 30 days of saves, so a recent unbookmark shows the next day. Neither goes deeper than 100 pages. A run that can't read a head goes on with the rest and ends in `error`.
3. **Fetches context for the new saves:** the conversation each sits in, and the tweets it quotes three levels deep. Each missing piece takes the cheapest route that can supply it: Twitter's login-free embed endpoint for a single tweet, its parent and what it quotes; the logged-in API for conversations, the rest of an author's thread that Twitter cut short, and a long post's full text. A fetch that leaves its gap open three times waits a week before the next try.
4. **Walks all of Bookmarks once a week, then all of Likes once a month,** to find removals. Neither runs when this run couldn't read that list's head. The Likes walk takes at most 600 requests a day, retries included. A walk the cap stops goes on from where it stopped on the next run, over as many days as it takes, and removes nothing until it is done.
5. **Reads who the account follows and who follows it** once a week, the followers from the v1.1 endpoint, because the GraphQL one answers 404. The pair is recorded only when both lists were read to the end; a failed read is tried again a day later.
6. **Fills missing context for older saves,** Bookmarks and then Likes, each newest first. Before those, a save whose newest stored conversation was fetched less than 24 hours after it was published is asked for it once more, no sooner than 48 hours after publication, since authors go on adding to a thread; what the first fetch showed is kept.

One such run writes at a time. A second one started meanwhile reports `busy` and sends nothing. A run that is killed loses at most the answer it was receiving: the next one goes on from the store. A walk of a whole list and the conversations continue where they stopped; a head read or a follow-list read starts over.

Every form but `--status` prints one JSON line to stdout whose `outcome` sets the exit code; diagnostics go to stderr. A run and `--rebuild` name every archived response the index couldn't read in `problemResponses`; none of them fails the run. `--status` prints its JSON and exits `0`.

| `outcome` | Exit | Means |
| --- | --- | --- |
| `complete` | `0` | The run did what was due within its limits. A walk of all Likes may still be open, to go on tomorrow, and a follow-list read or a context fetch that failed is tried again. |
| `error` | `1` | The run stopped on something it can't continue past (no clear answer to the account check, a response that couldn't be archived, a stop signal, invalid usage, `BIRD_ARCHIVE_DIR` set), or it couldn't read the head of Bookmarks or Likes whole, whether or not its cap was then spent. For `sync timelines`, a page's read failed. For `sync grok`, X gave no key, grok.com refused a request, the list or three chats in a row couldn't be read, or the key opens another Grok account. |
| `budget` | `3` | The job's cap is spent, or the whole account reached its limit; `detail` says which. The next run continues; a scheduler counts this as success. |
| `busy` | `4` | Another run of the same job is still going. |
| `halted` | `5` | The halt is in force, or this run set it. |
| `dry_run` | `6` | `--dry-run` printed its plan. |

### The home timelines

`bird sync timelines` records what the account's For You and Following pages showed, once for every program that needs it. It runs on a machine whose config turns `sync.timelines` on: `true` to read each page every 30 minutes, or `{ forYou: 15, following: 30 }` to give a page its own interval in minutes, a page left out keeping 30. The setting starts nothing: a scheduled job runs the command at the shorter interval, and each run reads only the pages that are due.

- **A read** of For You goes three pages deep, fewer if the page ends sooner, which gives about 80 tweets. One of Following takes one page, about 100 tweets with the conversations' earlier ones, and up to three when it has to catch up (below). The requests are the ones `bird home` sends, a few seconds apart.
- **A read is finished** only when every response it asked for is a whole page and is archived. One record is then appended to `timelines/<page>.jsonl`, naming the responses in order. A read that fails is recorded with its cause, in Twitter's words where it gave any, and never counts as a read. One whose responses arrive more than five minutes apart fails too: usually the machine slept in between, and the first page no longer joins the rest. The two pages succeed or fail apart.
- **Following can miss tweets.** Its page runs from the newest entry to the oldest, a conversation counting as its last tweet. When a read's oldest entry is newer than the newest of the last finished read, tweets between them went unseen, so the read goes on, three pages at most. What it still didn't reach is recorded as `missed`: the ids between which the hole lies.
- **A page is due** once its interval has passed since the run that last read it started, whether that read finished or failed. A run may take it sooner by half of the shorter interval, and by 7.5 minutes at most, so a start a little early or late neither skips a read nor adds one. A failed read that got no answer from Twitter, as on a machine that is offline or has just woken, doesn't count, so the page stays due. A run sends nothing for a page that isn't due and reports it as `early`, with the time it is due as `dueAt`.
- **It stays inside its limits** (Limits): a lock and a cap of its own, so it runs while `bird sync` does, and the halt and the account's limit, which both share. It never waits out a rate-limit pause: the page's read fails, and later runs send that page nothing until the pause is over. A request whose whole answer hasn't arrived after 30 seconds fails, unless `--timeout` or `timeoutMs` sets another limit.
- **The first run checks the account** as `bird sync` does, when the store has no `account.json` yet.

Its JSON line gives `pages`, what became of each page, and `sent`, the requests its reads made.

`bird home --synced`, with `--following` for the other page, prints the last finished read as `bird home` would under the same output flags, `_raw` included under `--json-full`, and adds `readAt` and `position` to each tweet. It prints the whole read: `-n` is accepted and has no effect. `--since <time>`, an ISO 8601 time with its zone, prints every read that finished after that time instead, oldest first, a tweet once for each read that showed it, so a caller that passes the newest `readAt` it has seen misses no read. It checks, in this order:

| This machine | `bird home --synced` |
| --- | --- |
| The account is halted | Exits `5` |
| `sync.timelines` isn't turned on | Fetches as `bird home` does, `-n` included; `--since` then has no effect |
| The page's last finished read is less than one and a half of its intervals old (45 minutes at the default), or less than 15 minutes | Prints it, or the reads after `--since` |
| The last finished read is older, or there is none | Waits up to 45 seconds for a new one, since a laptop that just woke has a run on its way, then exits `7` |

Where `sync.timelines` is turned on it never makes a request, so a caller that gets a `5` or a `7` has a failed read and shouldn't fetch for itself. Both print one line on stderr with the cause, in Twitter's words where it gave any (`temporarily locked`, `HTTP 429`, `HTTP 401`), and the age of the last finished read, which a `5` leaves out when the record of reads can't be read.

### The chats with Grok

`bird sync grok` stores the chats the account has with Grok inside X, such as those begun by pressing Grok's button on a post. It runs on a machine whose config sets `sync.grok` to `true`. X keeps these chats on grok.com, so a run asks X for a temporary key and reads grok.com with it.

- **A run** asks for one key, reads the whole list of chats, then reads the chats it never stored and after them the ones that changed since their copy was read, or that were empty or still being answered then. A chat an earlier run couldn't read comes after all others. The first run also checks the account as `bird sync` does, and records which Grok account the key opens. A later key that opens another account ends the run with nothing stored.
- **Only chats had inside X are read.** One begun on grok.com or in another app is counted as `elsewhere` and never opened.
- **A chat is kept for good**, one file each with every field grok.com sent, also once it is gone from the list. One takes some tens of kilobytes, so a few hundred a year come to some megabytes. A chat that changed replaces its copy.
- **Each chat's post is stored too.** A first message that links to exactly one post says what the chat is about; any other chat is about no clear post. A post the index knows nothing of is asked of the login-free embed endpoint, and the next `bird sync` indexes the answer. Neither the chat nor the post becomes a like, a bookmark or any other save.
- **A read is due once a day**, 24 hours after the last request a run sent to grok.com. A start before that sends nothing and ends in `complete`, so a scheduled job can start the command every hour or few. A run that spends its cap ends in `budget`, and the next day's goes on from there.
- **A refusal ends the run.** After a 401, 403 or 429 from grok.com a run keeps what it has and asks grok.com for nothing more, nor X for a new key. Any other failure skips that chat until the next run, and after three in a row the run asks for no more chats. The posts are still fetched, since they come from another site. An answer that is no chat, or an empty one, never replaces a stored copy.

The JSON line of a run that asked for anything gives, under `grok`, how many chats were `listed`, `elsewhere`, `unreadable`, `added`, `updated`, `left` for the next run and `failed`, the `posts` that were `missing` and `answered`, and the `requests` sent to `twitter`, `grok` and `embed`. `--status` gives the number of stored chats, the last run's outcome and when the next read is due.

### When a save counts as removed

A save missing from a page proves nothing by itself: pages fail, lists stall, and a list can end early. A save is recorded as removed only when all of these hold:

1. One walk read the list from its head without a gap, to the end or to any depth. Every page is valid (HTTP 200, a recognizable timeline with at least a cursor in it, no GraphQL errors, no entry that couldn't be read or that replaces another) and was requested with the cursor of the page before it. A valid retry of the same cursor repairs a bad page; a page that stays bad after three answers is read past, five of them at most, and the walk then proves nothing. The list ends at a valid page with no saves that repeats the cursor it was requested with, at a page with no next cursor, or at two consecutive valid pages with no saves and different cursors. A repeated cursor on a page that still holds saves is a stall, and a stalled walk proves nothing.
2. The walk then read the head again until one whole page showed only saves the walk had already shown, or the list ended. This catches a save added again while the walk was further down.
3. The save is on none of those pages. A page that could only be read in part still counts for what it shows.
4. The save's last sighting in that list predates the walk.

A missing save that ranked at or above the lowest save the walk showed is removed when the walk closes. One that ranked below everything a walk of the whole list showed is removed only when two such walks in a row, one begun after the other closed, both missed it and nothing showed it in between, because a list that ends early looks the same. A save the ledger has no rank for is treated as one of these. Twitter can also cut a long list short at one depth every time, and then both walks agree and are wrong. So when more than 100 saves rank below everything a walk showed, none of them is removed: the walk's record says `cut short`, and `belowListEnd` in `--status` counts the saves the last walk to the list's end didn't show. A removal deletes nothing: the entry keeps its history, and a later sighting restores it. After a removal the embed endpoint is asked about the tweet, and the answer is recorded beside the removal as `why`: `still served, so unliked`, `still served, so unbookmarked`, or `gone from Twitter`.

A bookmark's rank is its sort index, which carries its save time. A like's sort index only counts the entries of one response, so a like's rank is the like-time key in the bottom cursor of the page that last showed it.

## The store

Everything bird keeps lives under one directory, `~/.local/share/bird` unless `storeDir` in the config file names another (a relative path is taken from the home directory):

| Path | Holds | Original or derived |
| --- | --- | --- |
| `archive/YYYY/MM/DD/<time>-<operation>-<id>.json.gz` | Every response of X's API except DMs, account settings and Grok keys, whichever command fetched it, one gzip file each: `archivedAt`, `method`, `url`, `status`, `rateLimit` (the rate-limit headers and `retry-after`), and the raw `body` as a string. Request headers are never stored. Embed answers are archived the same way. | Original |
| `collections/<list>.jsonl` | The ledger of `likes` and `bookmarks`: one entry per save, one per line, in the list's own order. An entry holds `tweetId`, `status` (`present` or `removed`), `firstSeen`, `lastSeen`, `sortIndex`, a like's `rank`, and `events` (`added`, `removed` with the `walk` that proves it and `why`, `restored`). | Original |
| `collections/<list>.walks.jsonl` | One record per closed walk of that list: `id`, `kind` (`head` or `full`), `pages` (the archive records it read, every answer included), `ended` in words, `startedAt`, `closedAt`, and for a walk of the whole list `unconfirmed`, the saves it missed below everything it showed. | Original |
| `collections/follows.walks.jsonl` | One record per read of both follow lists to their ends; `pages` names the valid Following pages, then the valid followers pages. | Original |
| `timelines/<page>.jsonl` | One record per read of `for-you` and of `following`, oldest first: `result` (`finished` or `failed`), `startedAt` (when its run started), `at` (when it ended), then `responses` (its archive records, top of the page first) and `missed` (`after` and `before`, the ids around a hole in Following), or the `cause` of the failure and whether Twitter `answered` any of its requests. Kept whole. | Original |
| `grok/<conversation id>.json` | One chat with Grok: `readAt`, `listed` (its entry in grok.com's list as it was before the chat was read, `modifyTime` included) and `response` (the chat as grok.com sent it: `responses`, oldest first, each with its `sender`, `human` or `assistant`, and `message`). | Original |
| `account.json` | The user id and handle of the account the store belongs to, written by the first run of `sync`, `sync timelines` or `sync grok`. | Original |
| `grok-account.json` | The id of the Grok account the chats belong to, written by the first run of `sync grok`. | Original |
| `index.sqlite` | Tweets, users and context, built from the archive and the ledger. | Derived; deleting it loses nothing |
| `requests/<UTC day>.jsonl` | The request record: one line for each logged-in request any bird command sent, written before the request goes out. A line holds the time (`at`) and the `operation` and nothing else; a direct message or an account page is there by operation alone. A file is removed once its day is more than two days back. | Working state |
| `sync-state.json` | Sync's working state: its requests of the last 24 hours, embed requests per hour, the walks still being read, fetches waiting for another try, the last run's outcome. | Working state |
| `timelines-state.json` | The requests `sync timelines` sent in the last 24 hours. | Working state |
| `grok-state.json` | What `sync grok` sent in the last 24 hours to X, to grok.com and to the embed endpoint, and its last run's outcome. | Working state |
| `halt.json` | Present while the halt is in force (Limits): what set it, and `checkedAt`, when a lock was last checked. | Working state |
| `sync.lock`, `timelines.lock`, `grok.lock` | Name the `sync` run, the `sync timelines` run and the `sync grok` run that may write. | Working state |
| `halt-check.lock` | Names the process checking whether a lock is over. | Working state |

`BIRD_ARCHIVE_DIR` sends one command's responses to another folder, laid out as `archive/` is, for a program that keeps its own. Everything else stays in the store: such a command still obeys and sets the halt, and still counts in the request record. Responses kept elsewhere never reach the index, and `sync` writes nothing while the variable is set (Credentials and config).

A failed archive save warns on stderr without failing the command, except inside `sync`, where a response that can't be archived stops the run: the ledger refers to pages by their archive records.

### Index

A store folder holds the response archive in `archive/`, the collections ledger in `collections/`, and `index.sqlite`, a SQLite database built from those two and nothing else: deleting it loses nothing. `rebuildIndex(storeDir)` builds it from every response; `updateIndex(storeDir)` reads only the responses the index has not read and gives the same rows (both in `src/lib/store/index-build.ts`). An update does nothing when no response is new and the ledger is unchanged, and rebuilds when there is no index, its schema version is another, or it holds a response the archive no longer does.

**Reading it.** A build writes `index.sqlite.building` beside the index, flushes it, and renames it over `index.sqlite`, so the path always holds a whole index and a build that dies leaves the old one. A reader copies the file (`cp -c` costs no space) and opens its copy: SQLite on macOS fails a connection whose file was renamed over. A reader checks `meta.schema_version` (now `2`) and stops on any other value. One build runs at a time; the caller sees to that. A sync run reads the index in place, because its lock keeps every other build out, and opens it again after each update; `--dry-run` takes no lock and reads a copy.

**What it reads.** `Likes`, `Bookmarks`, `TweetDetail`, `Following` and `Followers` responses, the v1.1 `friends/list.json` and `followers/list.json`, and answers of the login-free embed endpoint (`cdn.syndication.twimg.com/tweet-result?id=<tweet id>`). Bodies are read with the schemas the live commands use. Every other operation stays in the archive unindexed, a response with an error status yields nothing, and a file that is not a readable record, or a 200 whose body is not JSON or not its operation's shape, is recorded in `responses.problem`, named in the build's result, and skipped: no single response fails a build. A user shown by id alone gets no row and is counted in the result's `bareUsers`; a follow list still holds the id.

**How responses merge.** Each rule is a maximum over a total order, so the rows depend on which responses were read and never on the order.

- An embed answer supplies a tweet's or user's content only while no logged-in response shows it; `route` says which supplied the row.
- Within a route, each field comes from the newest response that carries it. A field a later response leaves out, such as an article's body, keeps the value an earlier one gave.
- A long post's whole text outranks a copy that is cut short or lacks the long form, whichever is newer. `text_truncated` is 1 while only the first 280 characters are known.
- Among embed answers, the answer asked for the tweet outranks one that nests it.
- Video renditions are kept from every response, in `video_renditions`.
- A tombstone never removes a tweet's row: `tombstones` holds what Twitter said in place of a tweet, apart from the content in `tweets`. One that states a reason outranks one that does not, then the newer wins. A response that also carries a rate-limit or authentication error yields no tombstones.
- Equal fetch times break by file name.

**Tables.** Times are ISO 8601 UTC with milliseconds; `response` columns hold a response's name, its path under `archive/` without `.json.gz`.

| Table | Rows | Columns |
| --- | --- | --- |
| `meta` | Key and value | `schema_version`, `built_at`, `ledger_digest`, and `follows_at` (the fetch time of the first page of the follow lists read, absent with none) |
| `responses` | Every response read | `name`, `archived_at` (null for a file that is not a readable record), `kind`, `status`, `subject` (the tweet a `TweetDetail` or embed request asked for), `problem` (`unreadable`, `not-json`, `shape`) |
| `tweets` | One per tweet | `id`, `author_id`, `published_at` (Unix ms, from the id; from the stated time for an id older than that scheme), `created_at`, `text` (short links expanded, own media links removed), `lang`, `conversation_id`, `in_reply_to_id`, `in_reply_to_user_id`, `quoted_id`, `retweeted_id`, `is_note`, `text_truncated`, `media`, `links`, `card`, `article`, `metrics` (JSON), `route` (`logged-in` or `embed`), `first_seen_at`, `last_seen_at` (over every response of either route), `response` (the newest response supplying a field), `field_responses` (JSON: the fields that came from another response) |
| `users` | One per user | `id`, `screen_name`, `name`, `description`, `avatar_url`, `verified`, `following`, `followed_by`, `followers`, then `route` to `field_responses` as in `tweets`. A flag no response carried is null, not 0 |
| `sightings` | Each response that shows a tweet | `tweet_id`, `response` |
| `video_renditions` | Each listed rendition of a tweet's video | `tweet_id`, `image_url` (the media's poster), `url`, `content_type`, `bitrate`, `width`, `height`, `response` |
| `tombstones` | One per withheld tweet | `tweet_id`, `kind` (`TweetTombstone`, `TweetUnavailable`, `Missing` for a conversation whose own slot is empty, `NotFound` for an embed 404), `reason`, `observed_at`, `route`, `response` |
| `details` | Tweets whose own conversation is archived: a `TweetDetail` for the tweet that lists it as an entry of its own, whether that entry shows the tweet, a tombstone or nothing | `tweet_id`, `observed_at`, `response` (the newest) |
| `embed_answers` | The newest embed answer that settled a tweet | `tweet_id`, `outcome` (`tweet`, `tombstone`, `not-found`), `observed_at`, `response` |
| `follow_pages` | The users of each follow-list page, in order | `response`, `position`, `list` (`following` or `followers`), `user_id` |
| `follows` | The follow lists as last read whole | `user_id`, `following`, `follower` |
| `collection_items` | The ledger's saves | `collection` (`likes` or `bookmarks`), `tweet_id`, `position` (0 is the newest save), `status`, `first_seen_at`, `removed_observed_at`, `removed_why`, `sort_index` |
| `context` | Per save, how complete its context is | `collection`, `tweet_id`, `ancestors` and `quotes` (`not-applicable`, `complete`, `missing`, `unavailable`), `detail` (`observed` or `pending`) |
| `tweets_fts` | Full-text search (FTS5), `rowid` = tweet id | `tweet_id`, `text` (with an article's title and body), `author` (handle and name), `quoted` (the quoted tweet's text) |

**The ledger.** `collections/` holds JSON Lines files whose record shapes are the zod schemas in `src/lib/store/ledger-schema.ts`. `likes.jsonl` and `bookmarks.jsonl` hold one record per save, in the list's own order with the newest save first; `<list>.walks.jsonl` holds one record per closed walk of that list; `follows.walks.jsonl` holds one record per read of both follow lists to the end, naming its pages. The index takes saves as the ledger states them, and takes `follows` from the pages of the last record in `follows.walks.jsonl`, or of the one before when a page of it can't be read; a page the archive lacks fails the build rather than leave a follow list short.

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
  storeDir: "~/.local/share/bird",
  sync: {
    dailyRequests: 300,
    accountDailyRequests: 5500,
    bookmarksWalkDays: 7,
    likesWalkDays: 30,
    timelines: true,
    grok: true,
  },
}
```

A config file that exists but can't be read or parsed is an error, and so is a `storeDir`, `sync.dailyRequests`, `sync.accountDailyRequests`, `sync.timelines` or `sync.grok` of the wrong type or with an unusable value: every command that uses the store or the session exits `1` before it sends anything. `storeDir` is where the store lives (The store, above); every bird invocation from any shell or job writes its responses there, unless `BIRD_ARCHIVE_DIR` names another folder for them. `sync` sets its two request limits, the days between walks of a whole list, and with `timelines` whether this machine runs `bird sync timelines` and how often it reads each page (The home timelines, above; left out or `false`, the machine runs none, and the command exits `1`). `grok` says in the same way whether it runs `bird sync grok`.

The `BIRD_ARCHIVE_DIR` environment variable moves the response archive and nothing else (The store, above). It takes an absolute path, or one from `~/`, to a directory that exists or is still to be made; any other value, an empty one included, is an error like an unusable `storeDir`. With it set, every form of `sync` that writes the store (`sync`, `sync <tweet>`, `sync timelines`, `sync grok`, `--rebuild`, `--resume`) exits `1` before it does anything.

## Query IDs and feature flags

X addresses each GraphQL operation by a rotating query ID baked into its web bundles. A baseline map ships in `src/lib/query-ids.json`; at runtime `bird` scrapes the current IDs into `~/.config/bird/query-ids-cache.json` (`BIRD_QUERY_IDS_CACHE` moves it). Discovery reads the logged-in `x.com/home` page, sending the cookie to that page only and following no redirect, then scans its bundles and the lazy chunks its webpack runtime lists; without credentials, or when that page yields no bundles, it falls back to the logged-out pages, which serve a client without most of bird's operations. One 20-second deadline covers every fetch of a run, and a run merges what it found over the cache file, so an ID it missed survives. The cache lives 24 hours: the first read after it goes stale runs one refresh (except in `capture-page`, whose pause gate comes first; it refreshes on a 404), shared across processes by a lock file beside the cache; failed runs back off 1, 6, then 24 hours (`query-ids-cache.refresh-state.json`), each process checks at most once an hour, and `BIRD_QUERY_IDS_AUTO_REFRESH=0` turns this off. An operation missing from the cache reads with the baseline ID. A 404 forces one refresh and a retry, and several operations also rotate through known fallback IDs. When X rejects a request for missing feature flags (error 336), `bird` saves the flags it names as runtime overrides and retries, at most twice.

## Limits

- **The halt.** A response whose errors carry code 326, Twitter's temporary-lock message, or an authentication error (codes 32, 89, 239, 353) halts the account, whatever its HTTP status and whichever command received it. One exception: `whoami` and the commands that look up the account's own id try several account URLs, and an authentication error counts there only from the first, the settings page `x.com/settings/account` that `sync` checks too, because the others can refuse a valid session. That page also halts when X redirects it: to `/account/access` for a lock, or to a login page for a rejected session. A 403 or 401 without one of these doesn't. While `halt.json` exists or can't be read, every command that uses the account's session exits `5`, after a lock's check if one is due (below); `help`, `check`, `sync --status`, `sync --dry-run`, `sync --rebuild` and `query-ids` without `--fresh` still run. `bird sync --resume` sends the account check past the halt, and clears the halt only if the check passes and names the store's account. A person runs it; an agent never does.
- **The check after a lock.** bird finds out by itself when a lock is over. A command that would use the account's session while a lock halts it first asks for one page of For You, when five minutes have passed since the lock or the last check. If the lock is over, the halt is cleared and the command goes on with its own work, once; if not, it exits `5`, and so does every command of the next five minutes, sending nothing. Commands that start together share one check: the others wait up to 35 seconds for its answer. For You can answer with tweets and a lock error at once, so only a page of tweets with no error at all clears the halt. Any other answer leaves it, as does none within 30 seconds; a check that never left the machine, as when it is offline or the check can't be recorded, starts no wait, and the next command tries again. An authentication error, beside a lock error or alone, leaves the halt to a person. The check is in the request record and counts toward the account's limit, where `sync` and `sync timelines` make none; it counts toward neither job's cap. `halt.nextCheckAt` in `bird sync --status` gives the time of the next one, and so does the line a refused command prints. `bird home --synced` makes no check where it reads the store, since it sends nothing there.
- **Sync's request cap.** `bird sync` sends at most 300 logged-in requests in any 24 hours (`sync.dailyRequests`), account checks, retries and query-ID refreshes included. Each request is recorded in `sync-state.json` and in the request record before it is sent, so one that times out still counts, and one that can't be recorded isn't sent. No redirect is followed, since that would be a request nothing counted. `bird sync timelines` has a cap of its own, 1,200 in any 24 hours, recorded the same way in `timelines-state.json`. Reading both pages every 30 minutes needs 192, and For You every 5 makes it 912; further pages of Following come on top.
- **The request record.** Every logged-in request by any bird command, a retry and a query-ID scrape with the cookies included, is appended to `requests/` before it is sent, answered or not. A command that can't write there sends nothing and fails, saying so. Requests to the embed endpoint carry no credentials and aren't recorded. A redirect an ordinary command follows isn't counted apart.
- **The account's limit.** Before each request to X `sync`, `sync timelines` and `sync grok` count the last 24 hours of the request record, each request once, and at 5,500 or more (`sync.accountDailyRequests`) they send nothing, `--resume`'s account check included. A line that can't be read counts as a request, and when a file of the record can't be read, they send nothing. In a store whose record began less than 24 hours ago, the archive's responses stand in for the hours before it. The limit holds these three back only: other commands keep sending.
- **Sync's pacing.** One request at a time, each at least a minute after the last, whatever it asks and whichever run sent it, so no hour holds more than 60. When under a quarter of an endpoint's 15-minute quota is left, the run waits for the window to reset, and a new run keeps a pause an earlier one was asked for. Five errors in a row back an endpoint off for 15 minutes, and three back-offs stop it for the run. `sync timelines` keeps three to six seconds between its requests instead, and fails a read rather than wait out a pause.
- **The key to the Grok chats.** It opens the account's chats for about an hour. bird holds it in memory for one run: it is never stored, archived, printed or put on a command line, and an error in its place names only the step and the HTTP status. It goes to grok.com's list of chats and to single chats there, over HTTPS, and no redirect is followed with it. No Twitter cookie or token goes to grok.com.
- **Requests to grok.com.** At most 100 in any 24 hours, one at a time, three to six seconds apart, recorded in `grok-state.json` before they are sent. They aren't requests of the Twitter session, so they are in neither the request record nor the account's limit, and nothing grok.com answers sets the halt. The requests to X, one a run and two in the first, count like any other, under a cap of 10 in 24 hours that keeps failing runs from asking for key after key.
- **The embed endpoint.** It takes no credentials, so neither the halt nor the cap applies; sync keeps its own limits: one request every two seconds, 20,000 in 24 hours, and none after the first refusal or three requests in a row with no answer. Each run first asks for a tweet known to exist. Only that tweet in the answer opens the endpoint for the run, and a "not found" counts as final only then.

X advertises a request limit per endpoint per 15-minute window (for example `UserTweets` 50, `SearchTimeline` 50, `TweetDetail` 300, `HomeTimeline` 500), and each archived response records the live values. A command can cost several requests: `user-tweets` looks up the handle on every call, and every page is a request. A search query is capped at 512 characters.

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

The entry point parses arguments and builds the command program; each command resolves credentials and calls `TwitterClient`, which is composed from one module per API area (timelines, search, users, lists, posting, DMs, and so on). `sync grok` reads grok.com through a client of its own (`src/lib/grok-com.ts`), outside the gates, the archive and the halt. Every request to X's API goes through one fetch method that applies the timeout and hands the request to a gate. The entry point first has a lock that is due a check checked. The default gate refuses a request while the halt is in force, records it before sending it, sets the halt when the response shows a lock or a rejected session, and archives the response. `sync`, `sync timelines` and `sync grok` each run behind a stricter gate that also allows only the reads its job makes, counts each request against the job's cap and the account's limit before sending it, paces it, and stops the run when a response can't be archived. Shared parsers decode each timeline entry with the zod schemas in `src/lib/graphql-schemas.ts` and turn them into tweet and user objects, and the output module renders them as text or JSON. `capture-page` bypasses parsing and persists raw pages for the knowledge-base Twitter integration, which runs the binary as a subprocess.
