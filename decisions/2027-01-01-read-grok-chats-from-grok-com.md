# Read the chats with Grok from grok.com, 2027-01-01

**Decision (the operator's).** bird stores the chats the account has with Grok inside X. It may ask X for a temporary grok.com key on each run, to read only those chats, and never saves the key. A post the operator asked Grok about but didn't like or bookmark is stored and marked as nothing: asking isn't saving.

**Why grok.com.** X's own list of chats stops short of the newest ones, and its read of a single chat rejects the ids new chats have. X's web app itself reads them from grok.com with a key it asks X for. grok.com's list held every chat of the older one that was compared, so bird reads one source. grok.com answers bird's own process, under the name `bird`.

**Why the chats stay out of the archive and the index.** The archive holds X's answers, which the index is built from, and a key is a credential that would sit in it for good. A chat is one file that its next version replaces, and nothing bird prints needs to search chats.

**Why grok.com can't halt the account.** The halt guards the Twitter session. A chat quotes posts and errors freely, and a refusal by another site says nothing about a lock. So a run ends on a refusal and every other command goes on.

**Considered and left out.** Marking chats that leave the list: a copy is kept either way, and nothing reads the mark. Recording how far a run got: the stored files already say which chats are missing. Skipping the end of the list once known chats appear: the whole list is a few requests.

**What may break.** The key query's id is fixed in the code, since bird's query-ID discovery doesn't find it. If X changes it, runs end with `no key in the answer (HTTP 404)` and the id has to be read from X's web app again. grok.com states no limits; bird's own are a guess on the careful side.
