import type { Command } from "commander";
import type { CliContext } from "../cli/shared.js";
import { normalizeHandle } from "../lib/normalize-handle.js";
import { LabelKind, StatusKind } from "../lib/output.js";
import { TwitterClient } from "../lib/twitter-client.js";
import type { AboutAccountProfile, TwitterUser } from "../lib/twitter-client-types.js";

function formatUserProfile(user: TwitterUser, ctx: CliContext): string[] {
  const verified = user.isBlueVerified ? " ✓" : "";
  const lines: string[] = [`@${user.username} (${user.name})${verified}`];
  if (user.description) {
    lines.push(`  ${user.description}`);
  }
  if (user.location) {
    lines.push(`📍 ${user.location}`);
  }
  if (user.websiteUrl) {
    lines.push(`🌐 ${user.websiteUrl}`);
  }
  if (user.createdAt) {
    lines.push(`📅 Joined ${user.createdAt}`);
  }
  const counts: string[] = [];
  if (user.followersCount !== undefined) {
    counts.push(`${user.followersCount.toLocaleString()} followers`);
  }
  if (user.followingCount !== undefined) {
    counts.push(`${user.followingCount.toLocaleString()} following`);
  }
  if (user.tweetsCount !== undefined) {
    counts.push(`${user.tweetsCount.toLocaleString()} tweets`);
  }
  if (counts.length > 0) {
    lines.push(`${ctx.p(StatusKind.Info)}${counts.join(" · ")}`);
  }
  lines.push(`🔗 https://x.com/${user.username}`);
  return lines;
}

function formatAboutProfile(
  profile: AboutAccountProfile,
  ctx: CliContext,
  handle: string,
): string[] {
  const lines: string[] = [`${ctx.p(StatusKind.Info)}Account information for @${handle}:`];
  if (profile.accountBasedIn) {
    lines.push(`  Account based in: ${profile.accountBasedIn}`);
  }
  if (profile.createdCountryAccurate !== undefined) {
    lines.push(`  Creation country accurate: ${profile.createdCountryAccurate ? "Yes" : "No"}`);
  }
  if (profile.locationAccurate !== undefined) {
    lines.push(`  Location accurate: ${profile.locationAccurate ? "Yes" : "No"}`);
  }
  if (profile.source) {
    lines.push(`${ctx.l(LabelKind.Source)}${profile.source}`);
  }
  if (profile.learnMoreUrl) {
    lines.push(`  Learn more: ${profile.learnMoreUrl}`);
  }
  return lines;
}

type PagedUsersResult = {
  success: boolean;
  users?: TwitterUser[];
  nextCursor?: string;
  error?: string;
};

type UserListCommandOpts = {
  user?: string;
  count?: string;
  cursor?: string;
  all?: boolean;
  maxPages?: string;
  json?: boolean;
};

type UserListCommandSpec = {
  name: "following" | "followers";
  description: string;
  fetch: (
    client: TwitterClient,
    userId: string,
    count: number,
    cursor: string | undefined,
  ) => Promise<PagedUsersResult>;
};

function printUsers(users: TwitterUser[], ctx: CliContext): void {
  for (const user of users) {
    console.log(`@${user.username} (${user.name})`);
    if (user.description) {
      console.log(
        `  ${user.description.slice(0, 100)}${user.description.length > 100 ? "..." : ""}`,
      );
    }
    if (user.followersCount !== undefined) {
      console.log(`  ${ctx.p(StatusKind.Info)}${user.followersCount.toLocaleString()} followers`);
    }
    console.log("──────────────────────────────────────────────────");
  }
}

async function resolveUserIdOrExit(
  client: TwitterClient,
  requestedUserId: string | undefined,
  ctx: CliContext,
): Promise<string> {
  if (requestedUserId) {
    return requestedUserId;
  }

  const currentUser = await client.getCurrentUser();
  if (!currentUser.success || !currentUser.user?.id) {
    console.error(
      `${ctx.p(StatusKind.Err)}Failed to get current user: ${currentUser.error || "Unknown error"}`,
    );
    process.exit(1);
  }

  return currentUser.user.id;
}

async function runUserListCommand(
  program: Command,
  ctx: CliContext,
  spec: UserListCommandSpec,
  cmdOpts: UserListCommandOpts,
) {
  const opts = program.opts();
  const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
  const count = Number.parseInt(cmdOpts.count || "20", 10);
  const maxPages = cmdOpts.maxPages ? Number.parseInt(cmdOpts.maxPages, 10) : undefined;

  const usePagination = cmdOpts.all || cmdOpts.cursor;
  if (maxPages !== undefined && !cmdOpts.all) {
    console.error(`${ctx.p(StatusKind.Err)}--max-pages requires --all.`);
    process.exit(1);
  }
  if (maxPages !== undefined && (!Number.isFinite(maxPages) || maxPages <= 0)) {
    console.error(`${ctx.p(StatusKind.Err)}Invalid --max-pages. Expected a positive integer.`);
    process.exit(1);
  }

  const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

  for (const warning of warnings) {
    console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
  }

  if (!cookies.authToken || !cookies.ct0) {
    console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
    process.exit(1);
  }

  const client = new TwitterClient({ cookies, timeoutMs });
  const userId = await resolveUserIdOrExit(client, cmdOpts.user, ctx);

  if (cmdOpts.all) {
    const allUsers: TwitterUser[] = [];
    const seen = new Set<string>();
    let cursor: string | undefined = cmdOpts.cursor;
    let pageNum = 0;
    let nextCursor: string | undefined;

    while (true) {
      pageNum += 1;
      if (!cmdOpts.json) {
        console.error(`${ctx.p(StatusKind.Info)}Fetching page ${pageNum}...`);
      }

      const result = await spec.fetch(client, userId, count, cursor);

      if (!result.success || !result.users) {
        console.error(`${ctx.p(StatusKind.Err)}Failed to fetch ${spec.name}: ${result.error}`);
        process.exit(1);
      }

      let added = 0;
      for (const user of result.users) {
        if (!seen.has(user.id)) {
          seen.add(user.id);
          allUsers.push(user);
          added += 1;
        }
      }

      const pageCursor = result.nextCursor;
      if (!pageCursor || result.users.length === 0 || added === 0 || pageCursor === cursor) {
        nextCursor = undefined;
        break;
      }

      if (maxPages && pageNum >= maxPages) {
        nextCursor = pageCursor;
        break;
      }

      cursor = pageCursor;
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }

    if (cmdOpts.json) {
      console.log(JSON.stringify({ users: allUsers, nextCursor: nextCursor ?? null }, null, 2));
    } else {
      console.error(`${ctx.p(StatusKind.Info)}Total: ${allUsers.length} users`);
      if (nextCursor) {
        console.error(`${ctx.p(StatusKind.Info)}Stopped at --max-pages. Use --cursor to continue.`);
        console.error(`${ctx.p(StatusKind.Info)}Next cursor: ${nextCursor}`);
      }
      printUsers(allUsers, ctx);
    }

    return;
  }

  const result = await spec.fetch(client, userId, count, cmdOpts.cursor);
  if (result.success && result.users) {
    if (cmdOpts.json) {
      if (usePagination) {
        console.log(
          JSON.stringify({ users: result.users, nextCursor: result.nextCursor ?? null }, null, 2),
        );
      } else {
        console.log(JSON.stringify(result.users, null, 2));
      }
    } else {
      if (result.users.length === 0) {
        console.log("No users found.");
      } else {
        printUsers(result.users, ctx);
        if (result.nextCursor) {
          console.error(`${ctx.p(StatusKind.Info)}Next cursor: ${result.nextCursor}`);
        }
      }
    }
  } else {
    console.error(`${ctx.p(StatusKind.Err)}Failed to fetch ${spec.name}: ${result.error}`);
    process.exit(1);
  }
}

export function registerUserCommands(program: Command, ctx: CliContext): void {
  const registerUserListCommand = (spec: UserListCommandSpec): void => {
    program
      .command(spec.name)
      .description(spec.description)
      .option("--user <userId>", `User ID to get ${spec.name} for (defaults to current user)`)
      .option("-n, --count <number>", "Number of users to fetch per page", "20")
      .option("--cursor <cursor>", "Cursor for pagination (from previous response)")
      .option("--all", "Fetch all users (paginate automatically)")
      .option("--max-pages <number>", "Stop after N pages when using --all")
      .option("--json", "Output as JSON")
      .action(async (cmdOpts: UserListCommandOpts) =>
        runUserListCommand(program, ctx, spec, cmdOpts),
      );
  };

  registerUserListCommand({
    name: "following",
    description: "Get users that you (or another user) follow",
    fetch: (client, userId, count, cursor) => client.getFollowing(userId, count, cursor),
  });

  registerUserListCommand({
    name: "followers",
    description: "Get users that follow you (or another user)",
    fetch: (client, userId, count, cursor) => client.getFollowers(userId, count, cursor),
  });

  program
    .command("likes")
    .description("Get your liked tweets")
    .option("-n, --count <number>", "Number of likes to fetch", "20")
    .option("--all", "Fetch all likes (paged)")
    .option("--max-pages <number>", "Stop after N pages when using --all")
    .option("--cursor <string>", "Resume pagination from a cursor")
    .option("--json", "Output as JSON")
    .option("--json-full", "Output as JSON with full raw API response in _raw field")
    .action(
      async (cmdOpts: {
        count?: string;
        json?: boolean;
        jsonFull?: boolean;
        all?: boolean;
        maxPages?: string;
        cursor?: string;
      }) => {
        const opts = program.opts();
        const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
        const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);
        const count = Number.parseInt(cmdOpts.count || "20", 10);
        const maxPages = cmdOpts.maxPages ? Number.parseInt(cmdOpts.maxPages, 10) : undefined;

        const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

        for (const warning of warnings) {
          console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
        }

        if (!cookies.authToken || !cookies.ct0) {
          console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
          process.exit(1);
        }

        const usePagination = cmdOpts.all || cmdOpts.cursor;
        if (maxPages !== undefined && !usePagination) {
          console.error(`${ctx.p(StatusKind.Err)}--max-pages requires --all or --cursor.`);
          process.exit(1);
        }
        if (!usePagination && (!Number.isFinite(count) || count <= 0)) {
          console.error(`${ctx.p(StatusKind.Err)}Invalid --count. Expected a positive integer.`);
          process.exit(1);
        }
        if (maxPages !== undefined && (!Number.isFinite(maxPages) || maxPages <= 0)) {
          console.error(
            `${ctx.p(StatusKind.Err)}Invalid --max-pages. Expected a positive integer.`,
          );
          process.exit(1);
        }

        const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
        const includeRaw = cmdOpts.jsonFull ?? false;
        const timelineOptions = { includeRaw };
        const paginationOptions = { includeRaw, maxPages, cursor: cmdOpts.cursor };
        const result = usePagination
          ? await client.getAllLikes(paginationOptions)
          : await client.getLikes(count, timelineOptions);

        if (result.success) {
          const isJson = Boolean(cmdOpts.json || cmdOpts.jsonFull);
          ctx.printTweetsResult(result, {
            json: isJson,
            usePagination: Boolean(usePagination),
            emptyMessage: "No liked tweets found.",
          });
        } else {
          console.error(`${ctx.p(StatusKind.Err)}Failed to fetch likes: ${result.error}`);
          process.exit(1);
        }
      },
    );

  program
    .command("whoami")
    .description("Show which Twitter account the current credentials belong to")
    .action(async () => {
      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const quoteDepth = ctx.resolveQuoteDepthFromOptions(opts);

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
        process.exit(1);
      }

      if (cookies.source) {
        console.error(`${ctx.l(LabelKind.Source)}${cookies.source}`);
      }

      const client = new TwitterClient({ cookies, timeoutMs, quoteDepth });
      const result = await client.getCurrentUser();

      const credentialSource = cookies.source ?? "env/auto-detected cookies";

      if (result.success && result.user) {
        console.log(`${ctx.l(LabelKind.User)}@${result.user.username} (${result.user.name})`);
        console.log(`${ctx.l(LabelKind.UserId)}${result.user.id}`);
        console.log(`${ctx.l(LabelKind.Engine)}graphql`);
        console.log(`${ctx.l(LabelKind.Credentials)}${credentialSource}`);
      } else {
        console.error(
          `${ctx.p(StatusKind.Err)}Failed to determine current user: ${result.error ?? "Unknown error"}`,
        );
        process.exit(1);
      }
    });

  program
    .command("profile")
    .description("Show a user profile (bio, counts, location, website, join date)")
    .argument("<username>", "Twitter username (with or without @)")
    .option("--json", "Output as JSON")
    .action(async (username: string, cmdOpts: { json?: boolean }) => {
      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const normalizedHandle = normalizeHandle(username);

      if (!normalizedHandle) {
        console.error(`${ctx.p(StatusKind.Err)}Invalid username: ${username}`);
        process.exit(1);
      }

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
        process.exit(1);
      }

      const client = new TwitterClient({ cookies, timeoutMs });
      const result = await client.getUserProfile(normalizedHandle);

      if (result.success && result.user) {
        if (cmdOpts.json) {
          console.log(JSON.stringify(result.user, null, 2));
        } else {
          for (const line of formatUserProfile(result.user, ctx)) {
            console.log(line);
          }
        }
      } else {
        console.error(
          `${ctx.p(StatusKind.Err)}Failed to fetch profile: ${result.error ?? "Unknown error"}`,
        );
        process.exit(1);
      }
    });

  program
    .command("about")
    .description("Get account origin and location information for a user")
    .argument("<username>", "Twitter username (with or without @)")
    .option("--json", "Output as JSON")
    .action(async (username: string, cmdOpts: { json?: boolean }) => {
      const opts = program.opts();
      const timeoutMs = ctx.resolveTimeoutFromOptions(opts);
      const normalizedHandle = normalizeHandle(username);

      if (!normalizedHandle) {
        console.error(`${ctx.p(StatusKind.Err)}Invalid username: ${username}`);
        process.exit(1);
      }

      const { cookies, warnings } = await ctx.resolveCredentialsFromOptions(opts);

      for (const warning of warnings) {
        console.error(`${ctx.p(StatusKind.Warn)}${warning}`);
      }

      if (!cookies.authToken || !cookies.ct0) {
        console.error(`${ctx.p(StatusKind.Err)}Missing required credentials`);
        process.exit(1);
      }

      const client = new TwitterClient({ cookies, timeoutMs });
      const result = await client.getUserAboutAccount(normalizedHandle);

      if (result.success && result.aboutProfile) {
        if (cmdOpts.json) {
          console.log(JSON.stringify(result.aboutProfile, null, 2));
        } else {
          for (const line of formatAboutProfile(result.aboutProfile, ctx, normalizedHandle)) {
            console.log(line);
          }
        }
      } else {
        console.error(
          `${ctx.p(StatusKind.Err)}Failed to fetch account information: ${result.error ?? "Unknown error"}`,
        );
        process.exit(1);
      }
    });
}
