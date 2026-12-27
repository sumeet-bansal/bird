import type { GraphqlError } from "./graphql-schemas.js";

/** Twitter's error code for an account it has temporarily locked. */
export const ACCOUNT_LOCKED_CODE = 326;

// 32/89/239: bad or expired credentials; 353: ct0 mismatch.
export const AUTH_ERROR_CODES = new Set([32, 89, 239, ACCOUNT_LOCKED_CODE, 353]);

/** The numeric codes of a response's errors; Twitter sends some codes as strings. */
export function numericCodes(errors: GraphqlError[]): number[] {
  return errors.flatMap((error) => {
    const code = typeof error.code === "string" ? Number(error.code) : error.code;
    return typeof code === "number" && Number.isFinite(code) ? [code] : [];
  });
}
