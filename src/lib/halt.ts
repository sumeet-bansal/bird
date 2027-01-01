import { readFileSync, unlinkSync } from "node:fs";
import { z } from "zod";
import { isNotFound, writeFileDurable, writeJsonDurable } from "./store/files.js";
import { storePaths } from "./store/location.js";
import { ACCOUNT_LOCKED_CODE, AUTH_ERROR_CODES, numericCodes } from "./error-codes.js";

/**
 * The halt: while `halt.json` exists in the store, no bird command sends a logged-in request. Any
 * bird process sets it when a response shows the account locked or the session rejected, since
 * every later request would fail too and pressing on risks the account. After a lock, a command
 * that is about to use the session first checks whether the lock is over (`lock-check.ts`), and
 * clears the halt when it is. A rejected session waits for a person, who clears any halt with
 * `bird sync --resume`.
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
  /** When a lock was last checked, without clearing. */
  checkedAt: z.iso.datetime().optional(),
});
export type Halt = z.output<typeof HaltSchema>;

/** The least time from a lock to its first check, and from each check to the next. */
const LOCK_CHECK_COOLDOWN_MS = 5 * 60 * 1000;

/** From when a command checks the lock again. Undefined for a halt only a person clears. */
export function nextHaltCheck(halt: Halt): Date | undefined {
  switch (halt.reason) {
    case HaltReason.Locked: {
      const last = Date.parse(halt.checkedAt ?? halt.since);
      return Number.isNaN(last) ? undefined : new Date(last + LOCK_CHECK_COOLDOWN_MS);
    }
    case HaltReason.Auth:
    case HaltReason.Unreadable:
      return undefined;
  }
}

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
 * other authentication code is a rejected session, also beside a lock. A status alone decides
 * nothing, so a 403 or 401 without one of these doesn't halt, and neither does a tweet whose text
 * mentions a lock. With `believesRejection` false only a lock counts.
 */
export function haltEvidence(
  body: string,
  believesRejection = true,
): { reason: HaltReason; detail: string } | undefined {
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
  const rejected = errors.find((error) =>
    numericCodes([error]).some(
      (code) => code !== ACCOUNT_LOCKED_CODE && AUTH_ERROR_CODES.has(code),
    ),
  );
  if (rejected && believesRejection) {
    return { reason: HaltReason.Auth, detail: rejected.message ?? "" };
  }
  const locked = errors.find(
    (error) =>
      numericCodes([error]).includes(ACCOUNT_LOCKED_CODE) || LOCK_MESSAGE.test(error.message ?? ""),
  );
  return locked ? { reason: HaltReason.Locked, detail: locked.message ?? "" } : undefined;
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

/**
 * Sets the halt. The first evidence stands, except that a rejected session replaces a lock: that
 * one only a person can end.
 */
export function setHalt(root: string, halt: Halt): void {
  try {
    writeFileDurable(storePaths(root).halt, `${JSON.stringify(halt, null, 2)}\n`, {
      exclusive: true,
    });
  } catch (error) {
    const standing = readHalt(root);
    if (!standing) {
      throw error;
    }
    if (standing.reason === HaltReason.Locked && halt.reason === HaltReason.Auth) {
      writeJsonDurable(storePaths(root).halt, halt);
    }
  }
}

/** Whether the halt in force is still `lock` as it was read: not cleared, replaced or checked since. */
function stillStands(root: string, lock: Halt): boolean {
  const standing = readHalt(root);
  return (
    standing?.reason === HaltReason.Locked &&
    standing.since === lock.since &&
    standing.checkedAt === lock.checkedAt
  );
}

/** Sets when `lock` was last checked, undefined for never. False, and no change, if it moved on. */
export function markLockChecked(root: string, lock: Halt, checkedAt: string | undefined): boolean {
  const stands = stillStands(root, lock);
  if (stands) {
    writeJsonDurable(storePaths(root).halt, { ...lock, checkedAt });
  }
  return stands;
}

/** Clears `lock`. False, and no change, if it moved on. */
export function clearLock(root: string, lock: Halt): boolean {
  const stands = stillStands(root, lock);
  if (stands) {
    clearHalt(root);
  }
  return stands;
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

/** What ends a halt. */
export function describeHaltEnd(halt: Halt): string {
  const next = nextHaltCheck(halt);
  return next
    ? `The first command to use the account from ${next.toISOString()} on checks whether the lock is over. To clear it sooner, a person checks the session in the browser, then runs \`bird sync --resume\`.`
    : "Only a person can clear it, by checking the session in the browser and running `bird sync --resume`.";
}

/** The halt in one line, with the status and the words Twitter gave for it. */
export function describeHalt(halt: Halt): string {
  const since = halt.since ? ` since ${halt.since}` : "";
  const said = halt.detail.replaceAll(/\s+/g, " ").trim();
  const answer = halt.status ? `: HTTP ${halt.status}${said ? `, ${said}` : ""}` : "";
  return `the account is halted${since} (${halt.reason}${answer}). ${describeHaltEnd(halt)}`;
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
