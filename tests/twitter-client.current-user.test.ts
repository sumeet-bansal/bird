import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import { asFetch, asGraphqlResponse, validCookies } from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("TwitterClient getCurrentUser", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });

  it("asks the settings page alone when it names the account", async () => {
    mockFetch.mockResolvedValueOnce(
      new Response(
        String.raw`<script>{"user_id":"999","name":"The \"Tester\"","screen_name":"tester"}</script>`,
      ),
    );
    const client = new TwitterClient({ cookies: validCookies });
    expect(await client.getCurrentUser()).toEqual({
      success: true,
      user: { id: "999", username: "tester", name: 'The "Tester"' },
    });
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockFetch.mock.calls[0] ?? [];
    expect(url).toBe("https://x.com/settings/account");
    // The page is asked for as a browser asks, with none of the web app's API headers.
    expect(Object.keys(init.headers).toSorted()).toEqual(["cookie", "user-agent"]);
  });

  it("returns mapped user details from an API URL when the page names nobody", async () => {
    mockFetch.mockResolvedValueOnce(new Response("<html></html>")).mockResolvedValue(
      asGraphqlResponse({
        ok: true,
        status: 200,
        json: async () => ({
          user_id: "12345",
          screen_name: "tester",
          name: "Test User",
        }),
      }),
    );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(true);
    expect(result.user).toEqual({ id: "12345", username: "tester", name: "Test User" });
    expect(mockFetch).toHaveBeenLastCalledWith(
      expect.stringContaining("account/settings.json"),
      expect.any(Object),
    );
  });

  it("returns error when response lacks identifiers", async () => {
    mockFetch.mockImplementation(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ language: "en" }),
      text: async () => '{"language":"en"}',
    }));

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(false);
    expect(result.error).toContain("Could not");
  });

  it("surfaces HTTP errors", async () => {
    mockFetch.mockImplementation(async () => ({
      ok: false,
      status: 401,
      text: async () => "Unauthorized",
    }));

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(false);
    expect(result.error).toContain("HTTP 401");
  });

  it("tries the other settings page when everything before it 404s", async () => {
    mockFetch
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<html>"screen_name":"fallback","user_id":"999"</html>',
      });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(true);
    expect(result.user?.username).toBe("fallback");
    expect(result.user?.id).toBe("999");
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });

  it("skips an endpoint when JSON parsing fails", async () => {
    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          text: async () => "not json",
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          status: 200,
          json: async () => ({
            user_id: "12345",
            screen_name: "tester",
            name: "Test User",
          }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(true);
    expect(result.user).toEqual({ id: "12345", username: "tester", name: "Test User" });
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("continues on fetch errors", async () => {
    mockFetch
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockResolvedValueOnce({ ok: false, status: 404, text: async () => "not found" })
      .mockRejectedValueOnce(new Error("settings boom"))
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        text: async () => '<html>"screen_name":"fallback","user_id":"999"</html>',
      });

    const client = new TwitterClient({ cookies: validCookies });
    const result = await client.getCurrentUser();

    expect(result.success).toBe(true);
    expect(result.user?.username).toBe("fallback");
    expect(result.user?.id).toBe("999");
  });
});
