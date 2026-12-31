import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createRuntimeQueryIdStore, parseLazyChunkUrls } from "../src/lib/runtime-query-ids.js";
import { asFetch } from "./twitter-client-fixtures.js";

const CDN = "https://abs.twimg.com/responsive-web/client-web/";
const HOME_HTML = [
  `<script src="${CDN}vendor.aa11.js"></script>`,
  `<script src="${CDN}main.bb22.js"></script>`,
  // The webpack runtime's lazy-chunk maps: names by id, then hashes by id.
  `t.u=e=>(({101:"icons.5",102:"bundle.Saved",103:"i18n/xx",104:"plain"})[e]||e)+"."+({101:"h1",102:"h2",103:"h3",104:"h4",105:"h5"})[e]+"a.js"`,
].join("\n");

async function tempCache(contents?: unknown): Promise<string> {
  const dir = path.join(os.tmpdir(), `bird-test-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  const cachePath = path.join(dir, "query-ids-cache.json");
  if (contents !== undefined) {
    await writeFile(cachePath, JSON.stringify(contents), "utf8");
  }
  return cachePath;
}

/** A fake client: the home page above, `main` holding TweetDetail, the lazy `bundle.Saved` chunk holding Bookmarks. */
function homeFetch(): ReturnType<typeof vi.fn> {
  return vi.fn(async (url: string | URL) => {
    const asString = String(url);
    if (asString === "https://x.com/home") {
      return new Response(HOME_HTML, { status: 200 });
    }
    if (asString === `${CDN}main.bb22.js`) {
      return new Response(`e.exports={queryId:"td-new",operationName:"TweetDetail"}`);
    }
    if (asString === `${CDN}bundle.Saved.h2a.js`) {
      return new Response(`e.exports={queryId:"bm-new",operationName:"Bookmarks"}`);
    }
    if (asString.startsWith(CDN)) {
      return new Response("/* no operations */");
    }
    return new Response("logged-out client", { status: 200 });
  });
}

const stale = (ids: Record<string, string>) => ({
  fetchedAt: new Date(0).toISOString(),
  ttlMs: 1000,
  ids,
  discovery: { pages: [], bundles: [] },
});

describe("parseLazyChunkUrls", () => {
  it("names chunks by id when unnamed, skips non-code chunks, and puts bundles first", () => {
    expect(parseLazyChunkUrls(HOME_HTML)).toEqual([
      `${CDN}bundle.Saved.h2a.js`,
      `${CDN}plain.h4a.js`,
      `${CDN}105.h5a.js`,
    ]);
  });
});

const inheritedAutoRefresh = process.env["BIRD_QUERY_IDS_AUTO_REFRESH"];
function restoreAutoRefresh(): void {
  if (inheritedAutoRefresh === undefined) {
    delete process.env["BIRD_QUERY_IDS_AUTO_REFRESH"];
  } else {
    process.env["BIRD_QUERY_IDS_AUTO_REFRESH"] = inheritedAutoRefresh;
  }
}

describe("operation extraction", () => {
  it("never pairs an operation with a neighbouring definition's ID", async () => {
    const bundle = [
      `t.exports={queryId:"td-id",operationName:"TweetDetail",operationType:"query"}`,
      `n.exports={queryId:"bm-id",operationName:"Bookmarks",operationType:"query"}`,
      // Likes' own ID is elsewhere; the next queryId belongs to another operation's definition.
      `const a={operationName:"Likes",x:1},b={operationName:"Other",queryId:"other-id"}`,
      // Adjacent plain objects: each name keeps its own object's ID, in either key order.
      `const c={queryId:"lists-id",operationName:"ListByRestId"},d={queryId:"home-id",operationName:"HomeTimeline"}`,
      `const e={operationName:"Followers",x:1},f={queryId:"no-owner"}`,
    ].join(";");
    const cachePath = await tempCache();
    const fetchMock = vi.fn(async (url: string | URL) =>
      String(url).startsWith(CDN)
        ? new Response(bundle)
        : new Response(`<script src="${CDN}main.dd44.js"></script>`),
    );
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) });

    const { info } = await store.refresh(
      ["TweetDetail", "Bookmarks", "Likes", "ListByRestId", "HomeTimeline", "Followers"],
      { force: true },
    );

    expect(info?.snapshot.ids).toEqual({
      TweetDetail: "td-id",
      Bookmarks: "bm-id",
      ListByRestId: "lists-id",
      HomeTimeline: "home-id",
    });
  });
});

describe("logged-in discovery", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("sends the cookie only to the home page and finds operations in lazy chunks", async () => {
    const cachePath = await tempCache();
    const fetchMock = homeFetch();
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) });

    const { found, info } = await store.refresh(["TweetDetail", "Bookmarks"], {
      force: true,
      cookieHeader: "auth_token=a; ct0=c",
    });

    expect(found).toEqual(["TweetDetail", "Bookmarks"]);
    expect(info?.snapshot.ids).toEqual({ TweetDetail: "td-new", Bookmarks: "bm-new" });
    expect(info?.snapshot.discovery.pages).toEqual(["https://x.com/home"]);
    const calls = fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), init }));
    const withCookie = calls.filter((call) => JSON.stringify(call.init).includes("auth_token"));
    expect(withCookie.map((call) => call.url)).toEqual(["https://x.com/home"]);
    expect(withCookie[0]?.init).toMatchObject({ redirect: "manual" });
    expect(calls.some((call) => call.url.includes("i18n") || call.url.includes("icons"))).toBe(
      false,
    );
  });

  it("falls back to the logged-out pages without the cookie when home redirects", async () => {
    const cachePath = await tempCache();
    const fetchMock = vi.fn(async (url: string | URL, _init?: RequestInit) => {
      const asString = String(url);
      if (asString === "https://x.com/home") {
        return new Response("", { status: 302, headers: { location: "https://x.com/login" } });
      }
      if (asString.startsWith("https://x.com/")) {
        return new Response(`<script src="${CDN}anon.cc33.js"></script>`);
      }
      return new Response(`e.exports={queryId:"td-anon",operationName:"TweetDetail"}`);
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) });

    const { info } = await store.refresh(["TweetDetail"], {
      force: true,
      cookieHeader: "auth_token=a",
    });

    expect(info?.snapshot.ids["TweetDetail"]).toBe("td-anon");
    const withCookie = fetchMock.mock.calls.filter(([, init]) =>
      JSON.stringify(init).includes("auth_token"),
    );
    expect(withCookie.map(([url]) => String(url))).toEqual(["https://x.com/home"]);
  });

  it("keeps an ID another process wrote while discovery ran", async () => {
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    const inner = homeFetch();
    const fetchMock = vi.fn(async (url: string | URL, init?: RequestInit) => {
      if (String(url) === "https://x.com/home") {
        await writeFile(
          cachePath,
          JSON.stringify(stale({ TweetDetail: "td-old", Likes: "likes-other" })),
          "utf8",
        );
      }
      return inner(url, init);
    });
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) });

    await store.refresh(["TweetDetail", "Likes"], { force: true, cookieHeader: "c=1" });

    const written = JSON.parse(await readFile(cachePath, "utf8"));
    expect(written.ids).toEqual({ TweetDetail: "td-new", Likes: "likes-other" });
  });

  it("leaves a cache it can't read untouched", async () => {
    const cachePath = await tempCache(stale({ Likes: "likes-old" }));
    await chmod(cachePath, 0o000);
    try {
      const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(homeFetch()) });
      await expect(
        store.refresh(["TweetDetail"], { force: true, cookieHeader: "c=1" }),
      ).rejects.toThrow();
    } finally {
      await chmod(cachePath, 0o644);
    }
    expect(JSON.parse(await readFile(cachePath, "utf8")).ids).toEqual({ Likes: "likes-old" });
  });

  it("merges over the file, keeping IDs this run didn't find", async () => {
    const cachePath = await tempCache(stale({ Likes: "likes-old", TweetDetail: "td-old" }));
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(homeFetch()) });

    await store.refresh(["TweetDetail", "Likes"], { force: true, cookieHeader: "c=1" });

    const written = JSON.parse(await readFile(cachePath, "utf8"));
    expect(written.ids).toEqual({ Likes: "likes-old", TweetDetail: "td-new" });
    expect(written.discovery.foundOperations).toEqual(["TweetDetail"]);
  });
});

describe("refreshIfStale", () => {
  beforeEach(() => {
    delete process.env["BIRD_QUERY_IDS_AUTO_REFRESH"];
  });
  afterEach(restoreAutoRefresh);
  const admit = vi.fn(async () => undefined);
  beforeEach(() => {
    admit.mockClear();
  });

  it("leaves a fresh cache alone", async () => {
    const cachePath = await tempCache({
      ...stale({ TweetDetail: "td" }),
      fetchedAt: new Date().toISOString(),
      ttlMs: 60_000,
    });
    const fetchMock = homeFetch();
    await createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) }).refreshIfStale(
      ["TweetDetail"],
      "c=1",
      admit,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("refreshes a stale cache and clears the backoff", async () => {
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(homeFetch()) });

    await store.refreshIfStale(["TweetDetail"], "c=1", admit);

    expect(await store.getQueryId("TweetDetail")).toBe("td-new");
    const state = JSON.parse(
      await readFile(cachePath.replace(/\.json$/, ".refresh-state.json"), "utf8"),
    );
    expect(state).toEqual({ failures: 0, nextAttemptAt: 0 });
  });

  it("backs off after a failed run, across processes, and never throws", async () => {
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    const failing = vi.fn(async () => new Response("down", { status: 503 }));
    const clock = { now: 1_000_000_000_000 };
    const first = createRuntimeQueryIdStore({
      cachePath,
      fetchImpl: asFetch(failing),
      now: () => clock.now,
    });

    await first.refreshIfStale(["TweetDetail"], "c=1", admit);
    const state = JSON.parse(
      await readFile(cachePath.replace(/\.json$/, ".refresh-state.json"), "utf8"),
    );
    expect(state).toEqual({ failures: 1, nextAttemptAt: clock.now + 60 * 60 * 1000 });

    // Another process inside the backoff window doesn't try, so it counts no request.
    const calls = failing.mock.calls.length;
    const second = createRuntimeQueryIdStore({
      cachePath,
      fetchImpl: asFetch(failing),
      now: () => clock.now + 1000,
    });
    await second.refreshIfStale(["TweetDetail"], "c=1", admit);
    expect(failing.mock.calls.length).toBe(calls);
    expect(admit).toHaveBeenCalledTimes(1);

    // After it, the next failure backs off six hours.
    clock.now += 2 * 60 * 60 * 1000;
    const third = createRuntimeQueryIdStore({
      cachePath,
      fetchImpl: asFetch(failing),
      now: () => clock.now,
    });
    await third.refreshIfStale(["TweetDetail"], "c=1", admit);
    const next = JSON.parse(
      await readFile(cachePath.replace(/\.json$/, ".refresh-state.json"), "utf8"),
    );
    expect(next).toEqual({ failures: 2, nextAttemptAt: clock.now + 6 * 60 * 60 * 1000 });
    expect(await third.getQueryId("TweetDetail")).toBe("td-old");
  });

  it("neither runs nor backs off when it isn't admitted", async () => {
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    const fetchMock = homeFetch();
    const store = createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) });
    await store.refreshIfStale(["TweetDetail"], "c=1", () => Promise.reject(new Error("halted")));
    expect(fetchMock).not.toHaveBeenCalled();
    expect(existsSync(cachePath.replace(/\.json$/, ".refresh-state.json"))).toBe(false);
  });

  it("skips while another process holds a live lock", async () => {
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    await writeFile(cachePath.replace(/\.json$/, ".refresh-lock"), "", "utf8");
    const fetchMock = homeFetch();
    await createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) }).refreshIfStale(
      ["TweetDetail"],
      "c=1",
      admit,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("does nothing when BIRD_QUERY_IDS_AUTO_REFRESH=0", async () => {
    process.env["BIRD_QUERY_IDS_AUTO_REFRESH"] = "0";
    const cachePath = await tempCache(stale({ TweetDetail: "td-old" }));
    const fetchMock = homeFetch();
    await createRuntimeQueryIdStore({ cachePath, fetchImpl: asFetch(fetchMock) }).refreshIfStale(
      ["TweetDetail"],
      "c=1",
      admit,
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
