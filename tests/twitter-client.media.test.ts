import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { TwitterClient } from "../src/lib/twitter-client.js";
import {
  asFetch,
  asGraphqlResponse,
  expectDefined,
  validCookies,
} from "./twitter-client-fixtures.js";

const originalFetch = global.fetch;

afterEach(() => {
  global.fetch = originalFetch;
  vi.restoreAllMocks();
});

describe("TwitterClient uploadMedia", () => {
  let mockFetch: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    mockFetch = vi.fn();
    global.fetch = asFetch(mockFetch);
  });

  it("uploads an image and sets alt text", async () => {
    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          json: async () => ({ media_id_string: "999" }),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          json: async () => ({}),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const data = new Uint8Array([1, 2, 3, 4]);
    const result = await client.uploadMedia({ data, mimeType: "image/png", alt: "alt text" });

    expect(result.success).toBe(true);
    expect(result.mediaId).toBe("999");
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const [initUrl, initOptions] = expectDefined(mockFetch.mock.calls[0]);
    expect(String(initUrl)).toContain("upload.twitter.com");
    expect(initOptions.method).toBe("POST");
    expect(initOptions.body).toBeInstanceOf(URLSearchParams);
    expect((initOptions.body as URLSearchParams).get("command")).toBe("INIT");
    expect((initOptions.body as URLSearchParams).get("media_type")).toBe("image/png");

    const [, appendOptions] = expectDefined(mockFetch.mock.calls[1]);
    expect(appendOptions.method).toBe("POST");
    expect(appendOptions.body).toBeInstanceOf(FormData);
    const appendBody = appendOptions.body as FormData;
    expect(appendBody.get("command")).toBe("APPEND");
    expect(appendBody.get("media_id")).toBe("999");
    expect(appendBody.get("segment_index")).toBe("0");
    expect(appendBody.get("media")).toBeInstanceOf(Blob);

    const [, finalizeOptions] = expectDefined(mockFetch.mock.calls[2]);
    expect(finalizeOptions.body).toBeInstanceOf(URLSearchParams);
    expect((finalizeOptions.body as URLSearchParams).get("command")).toBe("FINALIZE");
    expect((finalizeOptions.body as URLSearchParams).get("media_id")).toBe("999");

    const [metaUrl, metaOptions] = expectDefined(mockFetch.mock.calls[3]);
    expect(String(metaUrl)).toContain("/media/metadata/create.json");
    expect(metaOptions.method).toBe("POST");
    expect(JSON.parse(metaOptions.body)).toEqual({
      media_id: "999",
      alt_text: { text: "alt text" },
    });
  });

  it("uploads a video and polls processing status", async () => {
    mockFetch
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          json: async () => ({ media_id_string: "777" }),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          json: async () => ({ processing_info: { state: "pending", check_after_secs: 0 } }),
        }),
      )
      .mockResolvedValueOnce(
        asGraphqlResponse({
          ok: true,
          json: async () => ({ processing_info: { state: "succeeded" } }),
        }),
      );

    const client = new TwitterClient({ cookies: validCookies });
    const data = new Uint8Array([1, 2, 3, 4, 5]);
    const result = await client.uploadMedia({ data, mimeType: "video/mp4", alt: "ignored" });

    expect(result.success).toBe(true);
    expect(result.mediaId).toBe("777");
    expect(mockFetch).toHaveBeenCalledTimes(4);

    const [, finalizeOptions] = expectDefined(mockFetch.mock.calls[2]);
    expect((finalizeOptions.body as URLSearchParams).get("command")).toBe("FINALIZE");

    const [statusUrl] = expectDefined(mockFetch.mock.calls[3]);
    expect(String(statusUrl)).toContain("command=STATUS");
  });
});
