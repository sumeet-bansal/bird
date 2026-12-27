import { ACCOUNT_CHECK_URL, CURRENT_USER_PAGES, CURRENT_USER_URLS } from "./account-check.js";
import { decodeResponse } from "./decode.js";
import type { QueryIdAttemptResult } from "./query-id-sequence.js";
import {
  failedWith404,
  finishCandidate,
  settleQueryIdAttempt,
  tryQueryIdCandidates,
} from "./query-id-sequence.js";
import {
  extractCursorFromInstructions,
  parseUsersFromInstructions,
} from "./timeline-instructions.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { truncateErrorBody } from "./twitter-client-base.js";
import {
  SETTINGS_NAME_REGEX,
  SETTINGS_SCREEN_NAME_REGEX,
  SETTINGS_USER_ID_REGEX,
  TWITTER_API_BASE,
} from "./twitter-client-constants.js";
import { buildFollowingFeatures } from "./twitter-client-features.js";
import type { CurrentUserResult, FollowingResult, TwitterUser } from "./twitter-client-types.js";
import {
  CurrentUserResponseSchema,
  FollowListResponseSchema,
  type RestUser,
  RestUserListResponseSchema,
} from "./users-schemas.js";

/** The variables of a GraphQL Following or Followers request. */
type FollowListVariables = {
  userId: string;
  count: number;
  includePromotedContent: boolean;
  cursor?: string;
};

export interface TwitterClientUserMethods {
  getCurrentUser(): Promise<CurrentUserResult>;
  checkAccount(): Promise<CurrentUserResult>;
  getFollowing(userId: string, count?: number, cursor?: string): Promise<FollowingResult>;
  getFollowers(userId: string, count?: number, cursor?: string): Promise<FollowingResult>;
  /** A page of the v1.1 followers list, which answers where the GraphQL one gives a 404. */
  getFollowersViaRest(userId: string, count: number, cursor?: string): Promise<FollowingResult>;
}

export function withUsers<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientUserMethods> {
  abstract class TwitterClientUsers extends Base {
    private async getFollowingQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("Following", ["BEkNpEt5pNETESoqMsTEGA"]);
    }

    private async getFollowersQueryIds(): Promise<string[]> {
      return this.getQueryIdCandidates("Followers", ["kuFUYP9eV1FPoEy4N-pi7w"]);
    }

    private parseUsersFromRestResponse(users: RestUser[] | null | undefined): TwitterUser[] {
      return (users ?? [])
        .map((u) => {
          const id = u.id_str ?? (typeof u.id === "number" ? String(u.id) : null);
          const username = u.screen_name ?? null;
          if (!id || !username) {
            return null;
          }
          return {
            id,
            username,
            name: u.name || username,
            description: u.description ?? undefined,
            followersCount: u.followers_count ?? undefined,
            followingCount: u.friends_count ?? undefined,
            isBlueVerified: u.verified ?? undefined,
            profileImageUrl: u.profile_image_url_https ?? undefined,
            createdAt: u.created_at ?? undefined,
          };
        })
        .filter((u) => u !== null);
    }

    async getFollowersViaRest(
      userId: string,
      count: number,
      cursor?: string,
    ): Promise<FollowingResult> {
      const params = new URLSearchParams({
        user_id: userId,
        count: String(count),
        skip_status: "true",
        include_user_entities: "false",
      });

      if (cursor) {
        params.set("cursor", cursor);
      }

      const urls = [
        `https://x.com/i/api/1.1/followers/list.json?${params.toString()}`,
        `https://api.twitter.com/1.1/followers/list.json?${params.toString()}`,
      ];

      let lastError: string | undefined;

      for (const url of urls) {
        try {
          const response = await this.fetchWithTimeout(url, {
            method: "GET",
            headers: this.getHeaders(),
          });

          if (!response.ok) {
            const text = await response.text();
            lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            continue;
          }

          const data = await decodeResponse(response, RestUserListResponseSchema, "followers/list");

          const users = this.parseUsersFromRestResponse(data.users);
          const nextCursor =
            data.next_cursor_str && data.next_cursor_str !== "0" ? data.next_cursor_str : undefined;

          return { success: true, users, nextCursor };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return { success: false, error: lastError ?? "Unknown error fetching followers" };
    }

    private async getFollowingViaRest(
      userId: string,
      count: number,
      cursor?: string,
    ): Promise<FollowingResult> {
      const params = new URLSearchParams({
        user_id: userId,
        count: String(count),
        skip_status: "true",
        include_user_entities: "false",
      });

      if (cursor) {
        params.set("cursor", cursor);
      }

      const urls = [
        `https://x.com/i/api/1.1/friends/list.json?${params.toString()}`,
        `https://api.twitter.com/1.1/friends/list.json?${params.toString()}`,
      ];

      let lastError: string | undefined;

      for (const url of urls) {
        try {
          const response = await this.fetchWithTimeout(url, {
            method: "GET",
            headers: this.getHeaders(),
          });

          if (!response.ok) {
            const text = await response.text();
            lastError = `HTTP ${response.status}: ${text.slice(0, 200)}`;
            continue;
          }

          const data = await decodeResponse(response, RestUserListResponseSchema, "friends/list");

          const users = this.parseUsersFromRestResponse(data.users);
          const nextCursor =
            data.next_cursor_str && data.next_cursor_str !== "0" ? data.next_cursor_str : undefined;

          return { success: true, users, nextCursor };
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return { success: false, error: lastError ?? "Unknown error fetching following" };
    }

    /** The signed-in account as one account URL names it. */
    private async currentUserFrom(url: string): Promise<CurrentUserResult> {
      try {
        const response = await this.fetchWithTimeout(url, {
          method: "GET",
          headers: this.getHeaders(),
        });

        if (!response.ok) {
          const text = await response.text();
          return { success: false, error: `HTTP ${response.status}: ${text.slice(0, 200)}` };
        }

        const data = await decodeResponse(response, CurrentUserResponseSchema, "current user");
        const username = data.screen_name ?? data.user?.screen_name;
        const userId =
          (typeof data.user_id === "string" ? data.user_id : null) ??
          data.user_id_str ??
          data.id_str ??
          data.user?.id_str ??
          (typeof data.user?.id === "string" ? data.user.id : null);

        if (!username || !userId) {
          return { success: false, error: "Could not determine current user from response" };
        }
        this.clientUserId = userId;
        const name = data.name ?? data.user?.name;
        return { success: true, user: { id: userId, username, name: name || username } };
      } catch (error) {
        return { success: false, error: error instanceof Error ? error.message : String(error) };
      }
    }

    /** The signed-in account by one request to the pinned URL, with no fallback. */
    async checkAccount(): Promise<CurrentUserResult> {
      return this.currentUserFrom(ACCOUNT_CHECK_URL);
    }

    /**
     * Fetch the account associated with the current cookies
     */
    async getCurrentUser(): Promise<CurrentUserResult> {
      let lastError: string | undefined;

      for (const url of CURRENT_USER_URLS) {
        const result = await this.currentUserFrom(url);
        if (result.success) {
          return result;
        }
        lastError = result.error;
      }

      // Fallback: scrape the authenticated settings page (HTML) for screen_name/user_id
      for (const page of CURRENT_USER_PAGES) {
        try {
          const response = await this.fetchWithTimeout(page, {
            headers: {
              cookie: this.cookieHeader,
              "user-agent": this.userAgent,
            },
          });

          if (!response.ok) {
            lastError = `HTTP ${response.status} (settings page)`;
            continue;
          }

          const html = await response.text();
          const usernameMatch = SETTINGS_SCREEN_NAME_REGEX.exec(html);
          const idMatch = SETTINGS_USER_ID_REGEX.exec(html);
          const nameMatch = SETTINGS_NAME_REGEX.exec(html);

          const username = usernameMatch?.[1];
          const userId = idMatch?.[1];
          const name = nameMatch?.[1]?.replace(/\\"/g, '"');

          if (username && userId) {
            return {
              success: true,
              user: {
                id: userId,
                username,
                name: name || username,
              },
            };
          }

          lastError = "Could not parse settings page for user info";
        } catch (error) {
          lastError = error instanceof Error ? error.message : String(error);
        }
      }

      return {
        success: false,
        error: lastError ?? "Unknown error fetching current user",
      };
    }

    /**
     * Get users that a user is following
     */
    async getFollowing(userId: string, count = 20, cursor?: string): Promise<FollowingResult> {
      return this.withFeatureHeal("following", async () => {
        const variables: FollowListVariables = {
          userId,
          count,
          includePromotedContent: false,
          ...(cursor ? { cursor } : {}),
        };

        const features = buildFollowingFeatures();

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        const tryOnce = async () =>
          settleQueryIdAttempt(
            await tryQueryIdCandidates<
              QueryIdAttemptResult<{ users: TwitterUser[]; nextCursor: string | undefined }>
            >({
              queryIds: await this.getFollowingQueryIds(),
              send: (queryId) =>
                this.fetchWithTimeout(
                  `${TWITTER_API_BASE}/${queryId}/Following?${params.toString()}`,
                  { method: "GET", headers: this.getHeaders() },
                ),
              handle: async (response, { had404 }) => {
                if (!response.ok) {
                  const text = await response.text();
                  return finishCandidate({
                    success: false,
                    error: `HTTP ${response.status}: ${truncateErrorBody(text)}`,
                    had404,
                  });
                }

                const data = await decodeResponse(response, FollowListResponseSchema, "Following");

                if (data.errors && data.errors.length > 0) {
                  return finishCandidate({
                    success: false,
                    error: data.errors.map((e) => e.message).join(", "),
                    had404,
                  });
                }

                const instructions =
                  data.data?.user?.result?.timeline?.timeline?.instructions ?? undefined;
                const users = parseUsersFromInstructions(instructions);
                const nextCursor = extractCursorFromInstructions(instructions);

                return finishCandidate({ success: true, users, nextCursor, had404 });
              },
            }),
            "Unknown error fetching following",
          );

        const { result, refreshed } = await this.withRefreshedQueryIdsOn404(tryOnce, failedWith404);
        if (result.success) {
          return { success: true as const, users: result.users, nextCursor: result.nextCursor };
        }

        if (refreshed) {
          // GraphQL Following can also return 404 (queryId churn / endpoint flakiness).
          // Fallback to the internal v1.1 REST endpoint used by the web client (cookie-auth; no dev API key).
          const restAttempt = await this.getFollowingViaRest(userId, count, cursor);
          if (restAttempt.success) {
            return restAttempt;
          }
        }

        return { success: false as const, error: result.error };
      });
    }

    /**
     * Get users that follow a user
     */
    async getFollowers(userId: string, count = 20, cursor?: string): Promise<FollowingResult> {
      return this.withFeatureHeal("following", async () => {
        const variables: FollowListVariables = {
          userId,
          count,
          includePromotedContent: false,
          ...(cursor ? { cursor } : {}),
        };

        const features = buildFollowingFeatures();

        const params = new URLSearchParams({
          variables: JSON.stringify(variables),
          features: JSON.stringify(features),
        });

        const tryOnce = async () =>
          settleQueryIdAttempt(
            await tryQueryIdCandidates<
              QueryIdAttemptResult<{ users: TwitterUser[]; nextCursor: string | undefined }>
            >({
              queryIds: await this.getFollowersQueryIds(),
              send: (queryId) =>
                this.fetchWithTimeout(
                  `${TWITTER_API_BASE}/${queryId}/Followers?${params.toString()}`,
                  { method: "GET", headers: this.getHeaders() },
                ),
              handle: async (response, { had404 }) => {
                if (!response.ok) {
                  const text = await response.text();
                  return finishCandidate({
                    success: false,
                    error: `HTTP ${response.status}: ${truncateErrorBody(text)}`,
                    had404,
                  });
                }

                const data = await decodeResponse(response, FollowListResponseSchema, "Followers");

                if (data.errors && data.errors.length > 0) {
                  return finishCandidate({
                    success: false,
                    error: data.errors.map((e) => e.message).join(", "),
                    had404,
                  });
                }

                const instructions =
                  data.data?.user?.result?.timeline?.timeline?.instructions ?? undefined;
                const users = parseUsersFromInstructions(instructions);
                const nextCursor = extractCursorFromInstructions(instructions);

                return finishCandidate({ success: true, users, nextCursor, had404 });
              },
            }),
            "Unknown error fetching followers",
          );

        const { result, refreshed } = await this.withRefreshedQueryIdsOn404(tryOnce, failedWith404);
        if (result.success) {
          return { success: true as const, users: result.users, nextCursor: result.nextCursor };
        }

        if (refreshed) {
          // GraphQL Followers regularly returns 404 (queryId churn / endpoint flakiness).
          // Fallback to the internal v1.1 REST endpoint used by the web client (cookie-auth; no dev API key).
          const restAttempt = await this.getFollowersViaRest(userId, count, cursor);
          if (restAttempt.success) {
            return restAttempt;
          }
        }

        return { success: false as const, error: result.error };
      });
    }
  }

  return TwitterClientUsers;
}
