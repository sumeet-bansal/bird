import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { z } from "zod";
import { summarizeIssues } from "../decode.js";
import {
  followWalksFile,
  type LedgerEntry,
  LedgerEntrySchema,
  ledgerEntriesFile,
  LedgerList,
  type LedgerWalk,
  LedgerWalkSchema,
  ledgerWalksFile,
} from "./ledger-schema.js";

/** Reading the collections ledger. A file that does not exist yet is an empty one. */

/** A ledger line that is not a record of its file's shape. The message holds no values. */
export class LedgerError extends Error {
  constructor(file: string, line: number, detail: string) {
    super(`${path.basename(file)} line ${line}: ${detail}`);
    this.name = "LedgerError";
  }
}

function readLines<Schema extends z.ZodType>(file: string, schema: Schema): z.output<Schema>[] {
  if (!existsSync(file)) {
    return [];
  }
  return readFileSync(file, "utf8")
    .split("\n")
    .flatMap((text, index): z.output<Schema>[] => {
      if (text.trim() === "") {
        return [];
      }
      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        throw new LedgerError(file, index + 1, "not JSON");
      }
      const parsed = schema.safeParse(value);
      if (!parsed.success) {
        throw new LedgerError(file, index + 1, summarizeIssues(parsed.error));
      }
      return [parsed.data];
    });
}

/** A list's saves in the list's own order, newest save first. */
export function readLedgerEntries(storeDir: string, list: LedgerList): LedgerEntry[] {
  return readLines(ledgerEntriesFile(storeDir, list), LedgerEntrySchema);
}

/** A list's closed walks, in the order they closed. */
export function readLedgerWalks(storeDir: string, list: LedgerList): LedgerWalk[] {
  return readLines(ledgerWalksFile(storeDir, list), LedgerWalkSchema);
}

/** The complete reads of both follow lists, in the order they closed. */
export function readFollowReads(storeDir: string): LedgerWalk[] {
  return readLines(followWalksFile(storeDir), LedgerWalkSchema);
}

/** A digest of every ledger file, which changes whenever any of them does. */
export function ledgerDigest(storeDir: string): string {
  const files = [
    ...Object.values(LedgerList).flatMap((list) => [
      ledgerEntriesFile(storeDir, list),
      ledgerWalksFile(storeDir, list),
    ]),
    followWalksFile(storeDir),
  ];
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(`${path.basename(file)}\n`);
    hash.update(existsSync(file) ? readFileSync(file) : "");
    hash.update("\n");
  }
  return hash.digest("hex");
}
