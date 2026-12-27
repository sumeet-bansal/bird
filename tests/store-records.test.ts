import { afterAll, describe, expect, it } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { gzipSync } from "node:zlib";
import {
  archiveDirOf,
  listArchive,
  nameAllows,
  readArchived,
} from "../src/lib/store/archive-files.js";
import { isEntityId, readableText, tweetPublishedAt } from "../src/lib/store/records.js";
import { archive, likesPage, makeStore, removeStores } from "./store-fixtures.js";

afterAll(removeStores);

describe("tweetPublishedAt", () => {
  it.each([
    {
      name: "an id that encodes its time gives that time, whatever a response states",
      // (1_700_000_000_000 - the id scheme's epoch) << 22
      id: "1724551110456246272",
      createdAt: "2020-01-01T00:00:00.000Z",
      expected: 1_700_000_000_000,
    },
    {
      name: "an id from before that scheme takes the stated time",
      id: "20",
      createdAt: "2006-03-21T20:50:14.000Z",
      expected: Date.parse("2006-03-21T20:50:14.000Z"),
    },
    {
      name: "an early id with no stated time reads as the scheme's first moment",
      id: "20",
      createdAt: undefined,
      expected: 1_288_834_974_657,
    },
  ])("$name", ({ id, createdAt, expected }) => {
    expect(tweetPublishedAt(id, createdAt)).toBe(expected);
  });
});

describe("readableText", () => {
  const link = (url: string, expandedUrl: string) => ({
    url,
    expandedUrl,
    displayUrl: expandedUrl,
  });

  it("expands each short link and drops the short links of the tweet's own media", () => {
    expect(
      readableText(
        "see https://t.co/a and https://t.co/a https://t.co/media",
        [link("https://t.co/a", "https://example.com/a")],
        ["https://t.co/media"],
      ),
    ).toBe("see https://example.com/a and https://example.com/a");
  });

  it("keeps a URL's replacement patterns as text", () => {
    expect(
      readableText("x https://t.co/a", [link("https://t.co/a", "https://example.com/?q=$&$1")], []),
    ).toBe("x https://example.com/?q=$&$1");
  });
});

describe("isEntityId", () => {
  it.each([
    ["101", true],
    ["9223372036854775807", true],
    // Past a signed 64-bit integer, which is what the index stores a tweet id's search row under.
    ["9223372036854775808", false],
    ["18446744073709551615", false],
    ["", false],
    ["10a", false],
    [null, false],
    [undefined, false],
  ])("%p → %p", (value, expected) => {
    expect(isEntityId(value)).toBe(expected);
  });
});

describe("the archive's files", () => {
  it.each([
    ["2026/12/20/2026-12-20T10-00-00-000Z-Likes-ab12cd34", true],
    ["2026/12/20/2026-12-20T10-00-00-000Z-list-json-ab12cd34", true],
    ["2026/12/20/2026-12-20T10-00-00-000Z-SearchTimeline-ab12cd34", false],
    ["2026/12/20/2026-12-20T10-00-00-000Z-UserLikes-ab12cd34", false],
    // A name in another form says nothing about its operation.
    ["2026/12/20/some-other-name", true],
  ])("%s may be an indexed response: %p", (name, expected) => {
    expect(nameAllows(name, ["Likes", "list-json"])).toBe(expected);
  });

  it("lists responses by name, in order, without files still being written", () => {
    const store = makeStore();
    const later = archive(store, likesPage("2026-12-21T10:00:00.000Z", []));
    const earlier = archive(store, likesPage("2026-12-20T10:00:00.000Z", []));
    writeFileSync(path.join(archiveDirOf(store), "2026/12/20/.half-written.json.gz.tmp"), "");
    writeFileSync(path.join(archiveDirOf(store), "2026/12/20/notes.txt"), "");

    expect(listArchive(archiveDirOf(store))).toEqual([earlier, later]);
    expect(listArchive(path.join(store, "no-such-folder"))).toEqual([]);
  });

  it("reads a response's time, request and body", () => {
    const store = makeStore();
    const name = archive(store, likesPage("2026-12-20T10:00:00.000Z", []));

    const record = readArchived(archiveDirOf(store), name);

    expect(record).toMatchObject({ archivedAt: "2026-12-20T10:00:00.000Z", status: 200 });
    expect(record?.url.pathname.endsWith("/Likes")).toBe(true);
    expect(JSON.parse(record?.body ?? "")).toHaveProperty("data");
  });

  it.each([
    ["bytes that are not gzip", Buffer.from("plain text")],
    ["gzip that is not JSON", gzipSync("not json")],
    ["JSON that is not a response record", gzipSync(JSON.stringify({ url: "https://x.com" }))],
  ])("reads %s as no record", (_name, bytes) => {
    const store = makeStore();
    const dir = path.join(archiveDirOf(store), "2026/12/20");
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, "bad-Likes-00000000.json.gz"), bytes);

    expect(readArchived(archiveDirOf(store), "2026/12/20/bad-Likes-00000000")).toBeUndefined();
  });

  it("throws for a response that is not there", () => {
    expect(() => readArchived(archiveDirOf(makeStore()), "2026/12/20/gone")).toThrow();
  });
});
