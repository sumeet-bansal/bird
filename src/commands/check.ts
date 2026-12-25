import type { Command } from "commander";
import type { CliContext } from "../cli/shared.js";
import { LabelKind, StatusKind } from "../lib/output.js";

export function registerCheckCommand(program: Command, ctx: CliContext): void {
  program
    .command("check")
    .description("Check credential availability")
    .action(async () => {
      const opts = program.opts();
      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      console.log(`${ctx.p(StatusKind.Info)}Credential check`);
      console.log("─".repeat(40));

      if (cookies.authToken) {
        console.log(`${ctx.p(StatusKind.Ok)}auth_token: ${cookies.authToken.slice(0, 10)}...`);
      } else {
        console.log(`${ctx.p(StatusKind.Err)}auth_token: not found`);
      }

      if (cookies.ct0) {
        console.log(`${ctx.p(StatusKind.Ok)}ct0: ${cookies.ct0.slice(0, 10)}...`);
      } else {
        console.log(`${ctx.p(StatusKind.Err)}ct0: not found`);
      }

      if (cookies.source) {
        console.log(`${ctx.l(LabelKind.Source)}${cookies.source}`);
      }

      if (warnings.length > 0) {
        console.log(`\n${ctx.p(StatusKind.Warn)}Warnings:`);
        for (const warning of warnings) {
          console.log(`   - ${warning}`);
        }
      }

      if (cookies.authToken && cookies.ct0) {
        console.log(`\n${ctx.p(StatusKind.Ok)}Ready to tweet!`);
      } else {
        console.log(`\n${ctx.p(StatusKind.Err)}Missing credentials. Options:`);
        console.log("   1. Login to x.com in Safari/Chrome/Firefox");
        console.log("   2. Set AUTH_TOKEN and CT0 environment variables");
        console.log("   3. Use --auth-token and --ct0 flags");
        process.exit(1);
      }
    });
}
