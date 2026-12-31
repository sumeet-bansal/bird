import type { StorePaths } from "../store/location.js";
import { readAccount, writeAccount } from "./ledger.js";
import type { SyncGate } from "./sync-gate.js";

export interface AccountReader {
  /** One request, to the pinned account check. */
  checkAccount(): Promise<{ success: boolean; user?: { id: string; username: string } }>;
}

/**
 * Checks that the session works and belongs to the account the store was started with, and records
 * the account when the store has none yet. Returns its user id. Throws when the check fails or
 * gives no clear answer; when that is because the gate stopped the run, the gate's `stop` says so.
 */
export async function verifyAccount(deps: {
  gate: SyncGate;
  reader: AccountReader;
  paths: StorePaths;
}): Promise<string> {
  const { gate, reader, paths } = deps;
  const { result, responses } = await gate.during({ label: "account check" }, async () => {
    try {
      return await reader.checkAccount();
    } catch {
      return undefined;
    }
  });
  if (!result?.success || !result.user) {
    const status = responses.at(-1)?.status;
    const answer = status === undefined ? "" : ` (HTTP ${status})`;
    throw new Error(`the account check gave no clear answer${answer}`);
  }
  const account = readAccount(paths);
  if (account && account.userId !== result.user.id) {
    throw new Error("the signed-in account is not the account this store belongs to");
  }
  if (account?.username !== result.user.username) {
    writeAccount(paths, { userId: result.user.id, username: result.user.username });
  }
  return result.user.id;
}
