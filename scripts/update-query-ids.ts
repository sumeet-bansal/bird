#!/usr/bin/env bun
/**
 * Discovers current Twitter GraphQL query IDs in the web client's bundles and updates
 * src/lib/query-ids.json, keeping the previous ID of any operation it doesn't find. Uses the
 * signed-in account's cookies when it can resolve them (`resolveCredentials`'s default sources);
 * logged-out pages serve a client without most of bird's operations.
 */

import fs from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { loadConfig } from "../src/cli/config.js";
import { resolveCredentials } from "../src/lib/cookies.js";
import { validate } from "../src/lib/decode.js";
import { accountGate } from "../src/lib/request-gate.js";
import { discoverQueryIds } from "../src/lib/runtime-query-ids.js";
import { resolveStoreDir, useStoreDir } from "../src/lib/store/location.js";
import {
  type OperationName,
  TARGET_QUERY_ID_OPERATIONS,
} from "../src/lib/twitter-client-constants.js";

/**
 * `src/lib/query-ids.json`, read entry by entry: a malformed ID drops only itself, so the IDs of
 * operations this run doesn't rediscover survive the rewrite. A file that is not an object holds
 * none.
 */
const QueryIdsFileSchema = z.record(z.string(), z.unknown());
const BaselineIdSchema = z.string().trim().min(1);

type QueryIds = Partial<Record<OperationName, string>>;

const QUERY_IDS_PATH = path.resolve(import.meta.dir, "../src/lib/query-ids.json");

async function readExistingIds(): Promise<QueryIds> {
  try {
    const ids = validate(QueryIdsFileSchema, JSON.parse(await fs.readFile(QUERY_IDS_PATH, "utf8")));
    if (!ids.success) {
      return {};
    }
    return Object.fromEntries(
      TARGET_QUERY_ID_OPERATIONS.flatMap((op) => {
        const id = BaselineIdSchema.safeParse(ids.data[op]);
        return id.success ? [[op, id.data]] : [];
      }),
    );
  } catch (error) {
    const missing =
      typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
    if (!missing) {
      console.warn("[warn] Failed to read existing query IDs:", error);
    }
    return {};
  }
}

async function main(): Promise<void> {
  const home = homedir();
  const config = loadConfig(home);
  useStoreDir(resolveStoreDir({ configured: config.storeDir, home }));
  const { cookies, warnings } = await resolveCredentials({});
  for (const warning of warnings) {
    console.warn(`[warn] ${warning}`);
  }
  if (!cookies.cookieHeader) {
    console.warn("[warn] No credentials; trying the logged-out pages only.");
  } else {
    // Discovery sends the account's cookies: it obeys the halt and counts like any request.
    await accountGate.admitQueryIdScrape();
  }

  const existing = await readExistingIds();
  const { discovered, bundles } = await discoverQueryIds({
    targets: [...TARGET_QUERY_ID_OPERATIONS],
    ...(cookies.cookieHeader ? { cookieHeader: cookies.cookieHeader } : {}),
  });
  console.log(`[info] Scanned up to ${bundles.length} bundles`);
  if (discovered.size === 0) {
    throw new Error("No query IDs discovered; extraction patterns may need an update.");
  }

  const nextIds: QueryIds = Object.fromEntries(
    TARGET_QUERY_ID_OPERATIONS.flatMap((op) => {
      const id = discovered.get(op)?.queryId ?? existing[op];
      return id ? [[op, id]] : [];
    }),
  );
  await fs.writeFile(QUERY_IDS_PATH, `${JSON.stringify(nextIds, null, 2)}\n`, "utf8");

  for (const op of TARGET_QUERY_ID_OPERATIONS) {
    const previous = existing[op];
    const current = nextIds[op];
    const found = discovered.get(op);
    if (!found) {
      console.warn(`⚠️  ${op}: not found${previous ? ` (kept ${previous})` : ""}`);
    } else if (previous && previous !== current) {
      console.log(`✅ ${op}: ${previous} → ${current} (${found.bundle})`);
    } else {
      console.log(`✅ ${op}: ${current} (${found.bundle})`);
    }
  }
  console.log(
    `[info] Found ${discovered.size}/${TARGET_QUERY_ID_OPERATIONS.length}; updated ${QUERY_IDS_PATH}`,
  );
}

main().catch((error) => {
  console.error("[error]", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
