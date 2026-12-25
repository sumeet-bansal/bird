# What a schema mismatch costs

## Status

**Accepted**

## Context

Every JSON response bird acts on is decoded with zod (`src/lib/decode.ts`, `src/lib/graphql-schemas.ts`, and the per-area schemas) before code reads its fields. The one exception is the envelope checks inside the capture transport (`captureGraphqlPage`); its callers decode the envelope it returns. X changes its payloads without notice, and one response often carries many independent items: timeline entries, list entries, news items, DM messages, users, and conversations. A mismatch has to cost something: the whole response, or only the part that failed. Before the zod rollout the code read everything through optional chaining and casts, which tolerated `null` and ignored fields it never read.

## Decision

- **Envelopes fail the request.** The path from the body to its items (instructions, cursors, `errors`) is decoded as a whole. A mismatch fails that request with a `DecodeError` naming the operation and the failing field paths. Reads with fallbacks move to their next query ID or endpoint, as they do for any thrown error.
- **Items fail alone.** Each timeline entry, list entry, news entry or module item, and DM message, user, or conversation is decoded on its own. One that fails is skipped with one stderr warning naming the failing paths, and the rest of the response is used.
- **Messages never carry values.** Responses hold other people's data and stderr reaches logs, so decode errors print field paths and issue codes only. A record key that isn't identifier-shaped, such as a numeric id or an email address, prints as `<key>`. A handle is identifier-shaped and would print, so no schema keys a record by handle, and DM items, which X keys by id, are decoded one at a time rather than as a record.
- **Schemas are permissive.** They name the fields bird reads, plus the few fixed-type fields `graphql-schemas.ts` lists, accept `null` wherever they accept absent (GraphQL nulls a field that failed beside `errors`), keep unknown fields, and type open string sets as `string`. A mismatch therefore means a field bird reads, or one of those fixed-type fields, changed type.
- **Writes describe only what they read.** A mutation's result schema names just the fields its caller reads, because the write has already happened: an unexpected shape elsewhere must not report a completed post or follow as a failure and invite a retry.
- **Decoding returns the original value.** The helper checks the value against the schema and returns it unchanged, not zod's rebuilt copy, so key order in `--json-full` `_raw` output and in article text stays as X sent it. Schemas may not transform types.
- **The archive checks the schemas.** `bun scripts/check-archive-schemas.ts` validates every registered operation against the local response archive. At the rollout it reported zero failures across all archived operations.

## Approaches Considered

- **Fail the whole response on any mismatch.** Rejected: one odd entry (a new card type, an ad variant) would break every scheduled read of that timeline until a fix shipped.
- **Skip silently.** Rejected: drift would go unnoticed until results thinned out.
- **Keep casting without validating.** Rejected by the side-project standard: code relies only on types a parse established.
- **Strict schemas.** Rejected: each field bird doesn't read would become a way to lose data it does read.

## Consequences

- A page whose items all fail yields nothing and stops pagination, the same as an empty page.
- Sustained drift shows up only as stderr warnings; nothing counts them.
- A `null` element inside an `errors` array still fails the envelope; the code before the rollout crashed on it too.
