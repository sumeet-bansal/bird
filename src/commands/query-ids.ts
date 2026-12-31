import type { Command } from "commander";
import { sumBy } from "es-toolkit";
import type { CliContext } from "../cli/shared.js";
import { StatusKind } from "../lib/output.js";
import { accountGate } from "../lib/request-gate.js";
import {
  type FeatureOverrides,
  getFeatureOverridesSnapshot,
  refreshFeatureOverridesCache,
} from "../lib/runtime-features.js";
import { runtimeQueryIds } from "../lib/runtime-query-ids.js";
import { TARGET_QUERY_ID_OPERATIONS } from "../lib/twitter-client-constants.js";

function countFeatureOverrides(overrides: FeatureOverrides): number {
  return (
    Object.keys(overrides.global ?? {}).length +
    sumBy(Object.values(overrides.sets ?? {}), (setOverrides) => Object.keys(setOverrides).length)
  );
}

/** The signed-in account's cookies for discovery, or undefined when none resolve. */
async function resolveCookieHeader(program: Command, ctx: CliContext): Promise<string | undefined> {
  try {
    const { cookies } = await ctx.resolveCredentialsFromOptions(program.opts());
    return cookies.cookieHeader ?? undefined;
  } catch {
    return undefined;
  }
}

export function registerQueryIdsCommand(program: Command, ctx: CliContext): void {
  program
    .command("query-ids")
    .description("Show or refresh cached Twitter GraphQL query IDs")
    .option("--json", "Output as JSON")
    .option("--fresh", "Force refresh (downloads X client bundles)", false)
    .action(async (cmdOpts: { json?: boolean; fresh?: boolean }) => {
      const operations = TARGET_QUERY_ID_OPERATIONS;

      if (cmdOpts.fresh) {
        console.error(`${ctx.p(StatusKind.Info)}Refreshing GraphQL query IDs…`);
        const cookieHeader = await resolveCookieHeader(program, ctx);
        if (!cookieHeader) {
          console.error(
            `${ctx.p(StatusKind.Warn)}No credentials; trying the logged-out pages only.`,
          );
        }
        try {
          if (cookieHeader) {
            await accountGate.admitQueryIdScrape();
          }
          const { found } = await runtimeQueryIds.refresh(operations, {
            force: true,
            ...(cookieHeader ? { cookieHeader } : {}),
          });
          console.error(
            `${ctx.p(StatusKind.Info)}Found ${found.length}/${operations.length} operations.`,
          );
          if (found.length === 0) {
            console.error(`${ctx.p(StatusKind.Warn)}No query IDs found; the cache is unchanged.`);
            process.exitCode = 1;
          }
        } catch (error) {
          console.error(
            `${ctx.p(StatusKind.Err)}Query ID refresh failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          console.error(`${ctx.p(StatusKind.Warn)}The cache is unchanged.`);
          process.exitCode = 1;
        }
        console.error(`${ctx.p(StatusKind.Info)}Refreshing feature overrides…`);
        await refreshFeatureOverridesCache();
      }

      const featureSnapshot = getFeatureOverridesSnapshot();
      const info = await runtimeQueryIds.getSnapshotInfo();
      if (!info) {
        if (cmdOpts.json) {
          console.log(
            JSON.stringify(
              {
                cached: false,
                cachePath: runtimeQueryIds.cachePath,
                featuresPath: featureSnapshot.cachePath,
                features: featureSnapshot.overrides,
              },
              null,
              2,
            ),
          );
          return;
        }
        console.log(`${ctx.p(StatusKind.Warn)}No cached query IDs yet.`);
        console.log(`${ctx.p(StatusKind.Info)}Run: bird query-ids --fresh`);
        console.log(`features_path: ${featureSnapshot.cachePath}`);
        return;
      }

      if (cmdOpts.json) {
        console.log(
          JSON.stringify(
            {
              cached: true,
              cachePath: info.cachePath,
              fetchedAt: info.snapshot.fetchedAt,
              isFresh: info.isFresh,
              ageMs: info.ageMs,
              ids: info.snapshot.ids,
              discovery: info.snapshot.discovery,
              featuresPath: featureSnapshot.cachePath,
              features: featureSnapshot.overrides,
            },
            null,
            2,
          ),
        );
        return;
      }

      console.log(`${ctx.p(StatusKind.Ok)}GraphQL query IDs cached`);
      console.log(`path: ${info.cachePath}`);
      console.log(`fetched_at: ${info.snapshot.fetchedAt}`);
      console.log(`fresh: ${info.isFresh ? "yes" : "no"}`);
      console.log(`ops: ${Object.keys(info.snapshot.ids).length}`);
      console.log(`features_path: ${featureSnapshot.cachePath}`);
      console.log(`features: ${countFeatureOverrides(featureSnapshot.overrides)}`);
    });
}
