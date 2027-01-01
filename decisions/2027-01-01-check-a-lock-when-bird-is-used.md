# Check a lock when bird is used, 2027-01-01

**Decision (the operator's).** After a lock, the next command that would use the session checks whether the lock is over, at most once in five minutes, and goes on with its own work when it is. `src/lib/lock-check.ts` owns the check for every command. A rejected session still waits for a person and `bird sync --resume`.

**Why.** A halt that only a person ends outlives the lock: once the account is unlocked, every command keeps failing until someone remembers the resume command. A schedule of growing waits (30 minutes, then 1, 2 and 4 hours), run by `bird sync timelines` alone, was built first and replaced before release. It could leave bird stopped for hours after an unlock, and it did nothing on a machine that doesn't sync timelines.

**Why one page of For You.** A check must not read as clear while the lock stands. For You carries the lock error beside its tweets, so a page of tweets with no error is the evidence. The account's settings page costs the same one request, but it reports a lock reliably only by redirecting, and it can load normally while the account is locked.

**What it costs.** At most 288 requests a day while a lock lasts, each in the request record and counted toward the account's limit.
