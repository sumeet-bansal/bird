import type { z } from "zod";

const MAX_ISSUES_SHOWN = 5;

/** A path segment that reads as a schema key; anything else may be a `z.record` key from the payload. */
const SCHEMA_KEY = /^[A-Za-z_$][\w$]*$/;

/**
 * An issue path as dotted segments. Array indices and identifier-shaped keys print as they are;
 * any other key (an email address, a numeric id) could be a record key taken from the payload,
 * so it prints as `<key>`. An identifier-shaped record key, such as a handle, still prints, so a
 * schema decoded here keys a `z.record` only by values that are not personal data.
 */
export function formatIssuePath(path: ReadonlyArray<PropertyKey>): string {
  if (path.length === 0) {
    return "(root)";
  }
  return path
    .map((segment) =>
      typeof segment === "number" || (typeof segment === "string" && SCHEMA_KEY.test(segment))
        ? String(segment)
        : "<key>",
    )
    .join(".");
}

/**
 * Names where a value failed its schema and how, as `path: code` pairs, never the payload's
 * values: responses carry other people's data. Paths are masked per `formatIssuePath`.
 */
export function summarizeIssues(error: z.ZodError): string {
  const shown = error.issues.slice(0, MAX_ISSUES_SHOWN).map((issue) => {
    const expected = issue.code === "invalid_type" ? ` (expected ${issue.expected})` : "";
    return `${formatIssuePath(issue.path)}: ${issue.code}${expected}`;
  });
  const hidden = error.issues.length - shown.length;
  return hidden > 0 ? `${shown.join("; ")}; +${hidden} more` : shown.join("; ");
}

/** A response body that is not JSON or does not match its schema. The message holds no payload values. */
export class DecodeError extends Error {
  readonly label: string;

  constructor(label: string, detail: string) {
    super(`${label}: ${detail}`);
    this.name = "DecodeError";
    this.label = label;
  }
}

/**
 * A schema whose output is its input, so it can vouch for the value it checked, which `validate`
 * returns in place of zod's copy. The type rejects a transform that changes the type; keeping out
 * `.catch()`, `.default()`, `.trim()`, and other same-type transforms is the schema author's job.
 */
export type ShapeSchema<T> = z.ZodType<T, T>;

export type Validation<T> = { success: true; data: T } | { success: false; error: z.ZodError };

function conforms<T>(schema: ShapeSchema<T>, value: unknown): value is T {
  return schema.safeParse(value).success;
}

/**
 * Checks `value` against `schema` and returns the value itself, not zod's parsed copy: zod
 * rebuilds objects with the schema's keys first, and bird's output depends on the payload's own
 * key order (`--json-full`'s `_raw`, and article text collected field by field).
 */
export function validate<T>(schema: ShapeSchema<T>, value: unknown): Validation<T> {
  if (conforms(schema, value)) {
    return { success: true, data: value };
  }
  const result = schema.safeParse(value);
  if (result.success) {
    throw new Error("schema accepted a value it had just rejected");
  }
  return { success: false, error: result.error };
}

/**
 * Checks a value already parsed from a response body against `schema`, throwing `DecodeError`
 * labelled `label` when it does not match.
 */
export function decodeValue<T>(value: unknown, schema: ShapeSchema<T>, label: string): T {
  const result = validate(schema, value);
  if (!result.success) {
    throw new DecodeError(
      label,
      `response did not match schema (${summarizeIssues(result.error)})`,
    );
  }
  return result.data;
}

/** Parses a JSON body and checks it with `schema`; see `decodeValue`. */
export function decodeText<T>(text: string, schema: ShapeSchema<T>, label: string): T {
  try {
    return decodeValue(JSON.parse(text), schema, label);
  } catch (error) {
    if (error instanceof SyntaxError) {
      throw new DecodeError(label, "response body is not valid JSON");
    }
    throw error;
  }
}

/** Reads a fetch response's body and decodes it with `schema`; see `decodeText`. */
export async function decodeResponse<T>(
  response: Response,
  schema: ShapeSchema<T>,
  label: string,
): Promise<T> {
  return decodeText(await response.text(), schema, label);
}
