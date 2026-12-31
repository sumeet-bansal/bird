import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { isNotFound, writeFileDurable } from "./store/files.js";
import { storePaths } from "./store/location.js";
import { ACCOUNT_LOCKED_CODE, AUTH_ERROR_CODES, numericCodes } from "./error-codes.js";

/**
 * The halt: while `halt.json` exists in the store, no bird command sends a logged-in request. Any
 * bird process sets it when a response shows the account locked or the session rejected, since
 * every later request would fail too and pressing on risks the account. Only `bird sync --resume`
 * clears it, after one passing account check.
 */

export enum HaltReason {
  /** Error 326 or Twitter's temporary-lock message. */
  Locked = "locked",
  /** An explicit authentication error code. */
  Auth = "auth",
  /** The halt file can't be read, or its directory can't be entered; it still halts. */
  Unreadable = "unreadable",
}

const HaltSchema = z.object({
  since: z.string(),
  reason: z.enum(HaltReason),
  /** The HTTP status and operation of the response that set it. */
  status: z.number(),
  operation: z.string(),
  /** Twitter's own error message. */
  detail: z.string(),
});
export type Halt = z.output<typeof HaltSchema>;

/** The fields that can say an account is locked; an odd one doesn't hide what the others say. */
const EvidenceSchema = z.object({
  code: z.union([z.number(), z.string()]).nullish().catch(null),
  message: z.string().nullish().catch(null),
});
const ErrorsSchema = z.object({ errors: z.array(z.unknown()).nullish() }).loose();

const LOCK_MESSAGE = /temporarily locked/i;

/**
 * What a response says that halts the account, if anything. Only the body's top-level `errors`
 * are read, whatever the HTTP status: error 326 or the temporary-lock message is a lock, and any
 * other authentication code is a rejected session. A status alone decides nothing, so a 403 or
 * 401 without one of these doesn't halt, and neither does a tweet whose text mentions a lock.
 */
export function haltEvidence(body: string): { reason: HaltReason; detail: string } | undefined {
  const errors = ((): Array<z.output<typeof EvidenceSchema>> => {
    try {
      const envelope = ErrorsSchema.parse(JSON.parse(body));
      // Each error is read on its own, so an odd one doesn't hide the lock beside it.
      return (envelope.errors ?? []).flatMap((raw) => {
        const error = EvidenceSchema.safeParse(raw);
        return error.success ? [error.data] : [];
      });
    } catch {
      return [];
    }
  })();
  const locked = errors.find(
    (error) =>
      numericCodes([error]).includes(ACCOUNT_LOCKED_CODE) || LOCK_MESSAGE.test(error.message ?? ""),
  );
  if (locked) {
    return { reason: HaltReason.Locked, detail: locked.message ?? "" };
  }
  const rejected = errors.find((error) =>
    numericCodes([error]).some((code) => AUTH_ERROR_CODES.has(code)),
  );
  return rejected ? { reason: HaltReason.Auth, detail: rejected.message ?? "" } : undefined;
}

/** The halt in force for the store at `root`, if any. Only a file that isn't there is no halt. */
export function readHalt(root: string): Halt | undefined {
  try {
    return HaltSchema.parse(JSON.parse(readFileSync(storePaths(root).halt, "utf8")));
  } catch (error) {
    if (isNotFound(error)) {
      return undefined;
    }
    return { since: "", reason: HaltReason.Unreadable, status: 0, operation: "", detail: "" };
  }
}

/** Sets the halt. The first evidence stands: a halt already in force is left as it is. */
export function setHalt(root: string, halt: Halt): void {
  try {
    writeFileDurable(storePaths(root).halt, `${JSON.stringify(halt, null, 2)}\n`, {
      exclusive: true,
    });
  } catch (error) {
    if (!existsSync(storePaths(root).halt)) {
      throw error;
    }
  }
}

/** Clears the halt. Throws when the file can't be removed, since the halt then still stands. */
export function clearHalt(root: string): void {
  try {
    unlinkSync(storePaths(root).halt);
  } catch (error) {
    if (!isNotFound(error)) {
      throw error;
    }
  }
}

/** The halt in one line, with the status and the words Twitter gave for it. */
export function describeHalt(halt: Halt): string {
  const since = halt.since ? ` since ${halt.since}` : "";
  const said = halt.detail.replaceAll(/\s+/g, " ").trim();
  const answer = halt.status ? `: HTTP ${halt.status}${said ? `, ${said}` : ""}` : "";
  return `the account is halted${since} (${halt.reason}${answer}). A person checks the session in the browser, then runs \`bird sync --resume\`.`;
}

/** A logged-in request refused because the halt is in force. */
class HaltedError extends Error {
  readonly halt: Halt;

  constructor(halt: Halt) {
    super(`bird: ${describeHalt(halt)}`);
    this.name = "HaltedError";
    this.halt = halt;
  }
}

export function refuseIfHalted(root: string): void {
  const halt = readHalt(root);
  if (halt) {
    throw new HaltedError(halt);
  }
}
