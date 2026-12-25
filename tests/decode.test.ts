import { describe, expect, it } from "bun:test";
import { z } from "zod";
import {
  DecodeError,
  decodeResponse,
  decodeText,
  decodeValue,
  validate,
} from "../src/lib/decode.js";

const PersonSchema = z.object({
  handle: z.string(),
  stats: z.object({ followers: z.number() }).loose(),
});

describe("decodeText", () => {
  it("returns the schema's output for a matching body", () => {
    const body = JSON.stringify({ handle: "example_user", stats: { followers: 3, extra: true } });
    expect(decodeText(body, PersonSchema, "PersonLookup")).toEqual({
      handle: "example_user",
      stats: { followers: 3, extra: true },
    });
  });

  it("throws a labelled DecodeError for a body that is not JSON, without echoing it", () => {
    const body = "Rate limit exceeded for invented-user";
    const error = (() => {
      try {
        decodeText(body, PersonSchema, "PersonLookup");
      } catch (caught) {
        return caught;
      }
      return undefined;
    })();
    expect(error).toBeInstanceOf(DecodeError);
    expect(error).toMatchObject({
      label: "PersonLookup",
      message: "PersonLookup: response body is not valid JSON",
    });
  });

  it("names the failing issue paths and codes, never the values", () => {
    const body = JSON.stringify({ handle: 404, stats: { followers: "invented-secret" } });
    expect(() => decodeText(body, PersonSchema, "PersonLookup")).toThrow(
      new DecodeError(
        "PersonLookup",
        "response did not match schema (handle: invalid_type (expected string); " +
          "stats.followers: invalid_type (expected number))",
      ),
    );
  });

  it("masks keys that could come from the payload", () => {
    const BookSchema = z.object({ owners: z.record(z.string(), z.number()) });
    const body = JSON.stringify({ owners: { "someone@example.com": "x", "12345": "y" } });
    expect(() => decodeText(body, BookSchema, "Book")).toThrow(
      new DecodeError(
        "Book",
        "response did not match schema (owners.<key>: invalid_type (expected number); " +
          "owners.<key>: invalid_type (expected number))",
      ),
    );
  });

  it("caps the issue summary", () => {
    const ManySchema = z.object({
      a: z.string(),
      b: z.string(),
      c: z.string(),
      d: z.string(),
      e: z.string(),
      f: z.string(),
      g: z.string(),
    });
    expect(() => decodeText("{}", ManySchema, "Many")).toThrow(
      /e: invalid_type \(expected string\); \+2 more\)$/,
    );
  });
});

describe("decodeValue", () => {
  it("returns the checked value itself for a matching value", () => {
    const value = { stats: { followers: 2 }, handle: "example_user" };
    expect(decodeValue(value, PersonSchema.loose(), "PersonLookup")).toBe(value);
  });

  it("throws the same labelled DecodeError decodeText throws for that body", () => {
    const value = { handle: 404, stats: { followers: "invented-secret" } };
    const expected = new DecodeError(
      "PersonLookup",
      "response did not match schema (handle: invalid_type (expected string); " +
        "stats.followers: invalid_type (expected number))",
    );
    expect(() => decodeValue(value, PersonSchema, "PersonLookup")).toThrow(expected);
    expect(() => decodeText(JSON.stringify(value), PersonSchema, "PersonLookup")).toThrow(expected);
  });
});

describe("validate", () => {
  it("returns the checked value itself, keys in payload order", () => {
    const value = { stats: { followers: 2 }, extra: 1, handle: "example_user" };
    const result = validate(PersonSchema.loose(), value);
    expect(result.success && result.data).toBe(value);
    expect(Object.keys(value)).toEqual(["stats", "extra", "handle"]);
  });
});

describe("decodeResponse", () => {
  it("decodes a fetch response body", async () => {
    const response = new Response(
      JSON.stringify({ handle: "example_user", stats: { followers: 1 } }),
    );
    expect(await decodeResponse(response, PersonSchema, "PersonLookup")).toEqual({
      handle: "example_user",
      stats: { followers: 1 },
    });
  });

  it("rejects with a DecodeError for a mismatched body", async () => {
    const response = new Response(JSON.stringify({ stats: {} }));
    await expect(decodeResponse(response, PersonSchema, "PersonLookup")).rejects.toBeInstanceOf(
      DecodeError,
    );
  });
});
