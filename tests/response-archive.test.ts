import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { type ArchivedResponse, isArchived } from "../src/lib/response-archive.js";
import { useStoreDir } from "../src/lib/store/location.js";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { asFetch, expectDefined, validCookies } from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;
const homeBody = JSON.stringify({ data: { home: { home_timeline_urt: { instructions: [] } } } });

function archivedFiles(dir: string): string[] {
  return readdirSync(path.join(dir, "archive"), { recursive: true, encoding: "utf8" })
    .filter((name) => name.endsWith(".json.gz"))
    .map((name) => path.join(dir, "archive", name));
}

function readEntry(file: string): ArchivedResponse {
  return JSON.parse(gunzipSync(readFileSync(file)).toString("utf8"));
}

describe("response archive", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), "bird-archive-"));
    useStoreDir(dir);
    global.fetch = asFetch(
      vi.fn().mockImplementation(
        async () =>
          new Response(homeBody, {
            status: 200,
            headers: { "x-rate-limit-remaining": "42" },
          }),
      ),
    );
  });

  afterEach(() => {
    global.fetch = originalFetch;
    useStoreDir(null);
    rmSync(dir, { recursive: true, force: true });
  });

  it("archives a timeline response in addition to returning it, without credentials", async () => {
    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getHomeTimeline(1);
    expect(result.success).toBe(true);

    const files = archivedFiles(dir);
    expect(files.length).toBeGreaterThan(0);
    const file = expectDefined(files[0]);
    expect(file).toContain("HomeTimeline");
    const entry = readEntry(file);
    expect(entry.body).toBe(homeBody);
    expect(entry.status).toBe(200);
    expect(entry.rateLimit["x-rate-limit-remaining"]).toBe("42");

    const raw = gunzipSync(readFileSync(file)).toString("utf8");
    expect(raw).not.toContain(validCookies.authToken);
    expect(raw).not.toContain(validCookies.ct0);
  });

  it("skips DMs, account settings and Grok keys", async () => {
    expect(isArchived("https://x.com/i/api/1.1/dm/inbox_initial_state.json")).toBe(false);
    expect(isArchived("https://x.com/i/api/account/settings.json")).toBe(false);
    expect(isArchived("https://x.com/settings/account")).toBe(false);
    expect(
      isArchived("https://x.com/i/api/graphql/any-id/grokAccountJwtQuery?variables=%7B%7D"),
    ).toBe(false);

    const client = new TwitterClient({ cookies: validCookies });
    await client.getCurrentUser();
    expect(existsSync(path.join(dir, "archive"))).toBe(false);
  });

  it("keeps a failed save from failing the read", async () => {
    // A file where the archive directory belongs: nothing can be written under it.
    writeFileSync(path.join(dir, "archive"), "");
    const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getHomeTimeline(1);

    expect(result.success).toBe(true);
    expect(logged).toHaveBeenCalled();
    logged.mockRestore();
  });

  it("drops paid ads from parsed tweets but keeps them in the archive", async () => {
    const tweet = (id: string) => ({
      content: {
        itemContent: {
          tweet_results: {
            result: {
              __typename: "Tweet",
              rest_id: id,
              legacy: { full_text: `tweet ${id}`, created_at: "Mon Jan 06 00:00:00 +0000 2025" },
              core: {
                user_results: {
                  result: {
                    __typename: "User",
                    rest_id: "u1",
                    legacy: { screen_name: "a", name: "A" },
                  },
                },
              },
            },
          },
        },
      },
    });
    const body = JSON.stringify({
      data: {
        home: {
          home_timeline_urt: {
            instructions: [
              {
                entries: [
                  { entryId: "tweet-1", ...tweet("1") },
                  { entryId: "promoted-tweet-2-abc", ...tweet("2") },
                ],
              },
            ],
          },
        },
      },
    });
    global.fetch = asFetch(
      vi.fn().mockImplementation(async () => new Response(body, { status: 200 })),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getHomeTimeline(1);

    expect(result.tweets?.map((t) => t.id)).toEqual(["1"]);
    const file = expectDefined(archivedFiles(dir)[0]);
    expect(readEntry(file).body).toContain("promoted-tweet-2-abc");
  });

  it("moves to BIRD_ARCHIVE_DIR alone: the halt and the request record stay in the store", async () => {
    // The whole command in its own process, over a `fetch` that answers every request with a lock.
    const [home, moved] = [path.join(dir, "home"), path.join(dir, "moved")];
    const store = path.join(home, ".local", "share", "bird");
    const preload = path.join(dir, "locked-twitter.ts");
    writeFileSync(
      preload,
      `globalThis.fetch = async () =>
        Response.json({ errors: [{ code: 326, message: "invented" }] }, { status: 403 });`,
    );
    const cli = path.resolve(import.meta.dir, "../src/cli.ts");
    const credentials = ["--auth-token", "invented", "--ct0", "invented"];
    const birdHome = (): number | null =>
      Bun.spawnSync([process.execPath, "--preload", preload, cli, ...credentials, "home"], {
        cwd: dir,
        env: { HOME: home, BIRD_ARCHIVE_DIR: moved, BIRD_QUERY_IDS_AUTO_REFRESH: "0" },
      }).exitCode;

    expect(birdHome()).toBe(1);
    const kept = (): string[] =>
      [store, moved].flatMap((root) =>
        readdirSync(root, { recursive: true, encoding: "utf8" })
          .filter((file) => /\.jsonl?(\.gz)?$/.test(file))
          .toSorted(),
      );
    const files = kept();
    expect(files).toEqual([
      "halt.json",
      expect.stringMatching(/^requests\/[\d-]+\.jsonl$/),
      expect.stringMatching(/^\d{4}\/\d{2}\/\d{2}\/.*-HomeTimeline-[0-9a-f]{8}\.json\.gz$/),
    ]);

    expect(birdHome()).toBe(5);
    expect(kept()).toEqual(files);
  });

  it("archives nothing in a process without a store", async () => {
    useStoreDir(null);
    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getHomeTimeline(1);

    expect(result.success).toBe(true);
    expect(existsSync(path.join(dir, "archive"))).toBe(false);
  });
});
