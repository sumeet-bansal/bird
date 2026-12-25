import type { Command } from "commander";
import type { CliContext } from "../cli/shared.js";
import { StatusKind } from "../lib/output.js";
import {
  type FeatureOverrides,
  getFeatureOverridesSnapshot,
  refreshFeatureOverridesCache,
} from "../lib/runtime-features.js";
import { runtimeQueryIds } from "../lib/runtime-query-ids.js";
import { TARGET_QUERY_ID_OPERATIONS } from "../lib/twitter-client-constants.js";

function countFeatureOverrides(overrides: FeatureOverrides): number {
  let count = 0;
  if (overrides.global) {
    count += Object.keys(overrides.global).length;
  }
  if (overrides.sets) {
    for (const setOverrides of Object.values(overrides.sets)) {
      count += Object.keys(setOverrides).length;
    }
  }
  return count;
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
        await runtimeQueryIds.refresh(operations, { force: true });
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
