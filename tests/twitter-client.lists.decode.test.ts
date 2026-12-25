// ABOUTME: Tests for how the list methods decode X's responses.
// ABOUTME: Covers the wire shape of a list node, malformed entries, and bodies the schemas reject.

import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  asFetch,
  graphqlResponse,
  privateClient,
  validCookies,
} from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

function ownedListsPayload(entries: unknown[]) {
  return {
    data: { user: { result: { timeline: { timeline: { instructions: [{ entries }] } } } } },
  };
}

function listEntry(list: unknown): unknown {
  return { content: { itemContent: { list } } };
}

function ownedListsClient(): TwitterClient {
  const client = new TwitterClient({ cookies: validCookies });
  const clientPrivate = privateClient(client);
  clientPrivate.getCurrentUser = async () => ({
    success: true,
    user: { id: "12345", username: "testuser", name: "Test User" },
  });
  clientPrivate.getListOwnershipsQueryIds = async () => ["first", "second"];
  clientPrivate.refreshQueryIds = async () => {};
  return client;
}

describe("TwitterClient lists decoding", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });

  it("passes a list's epoch-millisecond created_at through as X sends it", async () => {
    mockFetch.mockResolvedValueOnce(
      graphqlResponse(
        ownedListsPayload([
          listEntry({ id_str: "1", name: "Wire List", created_at: 1591829424000, mode: "Private" }),
        ]),
      ),
    );

    const result = await ownedListsClient().getOwnedLists();

    expect(result.success).toBe(true);
    expect(result.lists).toEqual([
      expect.objectContaining({ id: "1", createdAt: 1591829424000, isPrivate: true }),
    ]);
  });

  it("skips a malformed list entry and keeps the rest, naming no payload values", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    mockFetch.mockResolvedValueOnce(
      graphqlResponse(
        ownedListsPayload([
          listEntry({ id_str: "1", name: "Good List" }),
          listEntry({ id_str: "2", name: "Secret Name", member_count: "many" }),
          listEntry({ id_str: "3", name: "Other List" }),
        ]),
      ),
    );

    const result = await ownedListsClient().getOwnedLists();

    expect(result.success).toBe(true);
    expect(result.lists?.map((list) => list.id)).toEqual(["1", "3"]);
    expect(errors).toHaveBeenCalledTimes(1);
    const warning = String(errors.mock.calls[0]?.[0]);
    expect(warning).toContain("content.itemContent.list.member_count: invalid_type");
    expect(warning).not.toContain("Secret Name");
    expect(warning).not.toContain("many");
  });

  it("moves to the next query ID when a body does not match the envelope", async () => {
    mockFetch
      .mockResolvedValueOnce(graphqlResponse({ data: { user: "not an object" } }))
      .mockResolvedValueOnce(graphqlResponse({ data: { user: { result: "not an object" } } }));

    const result = await ownedListsClient().getOwnedLists();

    expect(result.success).toBe(false);
    expect(result.error).toBe(
      "ListOwnerships: response did not match schema (data.user.result: invalid_type (expected object))",
    );
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("fails a list timeline page whose body is not JSON", async () => {
    mockFetch.mockResolvedValueOnce(graphqlResponse(undefined, { body: "<html>" }));
    const client = new TwitterClient({ cookies: validCookies });
    privateClient(client).getListTimelineQueryIds = async () => ["only"];

    const result = await client.getListTimeline("1", 1);

    expect(result).toEqual({
      success: false,
      error: "ListLatestTweetsTimeline: response body is not valid JSON",
    });
  });

  it("fails on GraphQL errors even when the response also carries data", async () => {
    mockFetch.mockResolvedValueOnce(
      graphqlResponse({
        ...ownedListsPayload([listEntry({ id_str: "1", name: "Present List" })]),
        errors: [{ message: "First problem" }, { message: "Second problem" }],
      }),
    );

    const result = await ownedListsClient().getOwnedLists();

    expect(result).toEqual({ success: false, error: "First problem, Second problem" });
  });

  it("returns the GraphQL errors of a response whose data is null", async () => {
    mockFetch.mockResolvedValueOnce(
      graphqlResponse({ data: null, errors: [{ message: "Authorization: Denied" }] }),
    );
    const client = new TwitterClient({ cookies: validCookies });
    privateClient(client).getListTimelineQueryIds = async () => ["only"];

    const result = await client.getListTimeline("1", 1);

    expect(result).toEqual({ success: false, error: "Authorization: Denied" });
  });
});
