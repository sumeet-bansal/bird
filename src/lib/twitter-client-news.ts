import { z } from "zod";
import { decodeResponse, type ShapeSchema, summarizeIssues, validate } from "./decode.js";
import { GraphqlErrorsEnvelopeSchema, TimelineInstructionSchema } from "./graphql-schemas.js";
import { appendUnique } from "./paginate-cursor.js";
import type { AbstractConstructor, Mixin, TwitterClientBase } from "./twitter-client-base.js";
import { TWITTER_API_BASE } from "./twitter-client-constants.js";
import { buildExploreFeatures } from "./twitter-client-features.js";
import type { SearchResult, TweetData } from "./twitter-client-types.js";

const POST_COUNT_REGEX = /([\d.]+)([KMB]?)\s*posts?/i;
const POST_COUNT_MULTIPLIERS: Readonly<Record<string, number>> = {
  K: 1000,
  M: 1_000_000,
  B: 1_000_000_000,
};

/** The post count in text such as "12.5K posts", or undefined when the text holds none. */
function parsePostCount(text: string): number | undefined {
  const [, digits, suffix = ""] = text.match(POST_COUNT_REGEX) ?? [];
  if (digits === undefined) {
    return undefined;
  }
  const multiplier = POST_COUNT_MULTIPLIERS[suffix.toUpperCase()] ?? 1;
  return Math.round(Number.parseFloat(digits) * multiplier);
}

// Timeline IDs for different Explore tabs
const TIMELINE_IDS = {
  forYou: "VGltZWxpbmU6DAC2CwABAAAAB2Zvcl95b3UAAA==",
  trending: "VGltZWxpbmU6DAC2CwABAAAACHRyZW5kaW5nAAA=",
  news: "VGltZWxpbmU6DAC2CwABAAAABG5ld3MAAA==",
  sports: "VGltZWxpbmU6DAC2CwABAAAABnNwb3J0cwAA",
  entertainment: "VGltZWxpbmU6DAC2CwABAAAADWVudGVydGFpbm1lbnQAAA==",
} as const;

export type ExploreTab = keyof typeof TIMELINE_IDS;

const UrlHolderSchema = z.object({ url: z.string().nullish() }).loose();

/** The `itemContent` of an Explore entry: a trend, or another kind bird skips for lack of a name or title. */
const NewsItemContentSchema = z
  .object({
    name: z.string().nullish(),
    title: z.string().nullish(),
    description: z.string().nullish(),
    is_ai_trend: z.boolean().nullish(),
    trend_url: UrlHolderSchema.nullish(),
    social_context: z.object({ text: z.string().nullish() }).loose().nullish(),
    trend_metadata: z
      .object({
        url: UrlHolderSchema.nullish(),
        meta_description: z.string().nullish(),
        domain_context: z.string().nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();
type NewsItemContent = z.output<typeof NewsItemContentSchema>;

/** One element of a module entry's `items`, whose content sits at either level. */
const NewsModuleItemSchema = z
  .object({
    itemContent: NewsItemContentSchema.nullish(),
    item: z.object({ itemContent: NewsItemContentSchema.nullish() }).loose().nullish(),
  })
  .loose()
  .nullable();

/**
 * One Explore timeline entry: a single trend item, or a module of them. Module items stay unknown
 * so each is decoded on its own with `NewsModuleItemSchema`: one malformed item costs that item.
 */
const NewsTimelineEntrySchema = z
  .object({
    entryId: z.string().nullish(),
    content: z
      .object({
        itemContent: NewsItemContentSchema.nullish(),
        items: z.array(z.unknown()).nullish(),
      })
      .loose()
      .nullish(),
  })
  .loose();

/**
 * A GenericTimelineById response. Its instructions keep their entries unknown, so each entry is
 * decoded on its own with `NewsTimelineEntrySchema`: one malformed entry costs that entry.
 */
const GenericTimelineByIdResponseSchema = GraphqlErrorsEnvelopeSchema.extend({
  data: z
    .object({
      timeline: z
        .object({
          timeline: z
            .object({ instructions: z.array(TimelineInstructionSchema).nullish() })
            .loose()
            .nullish(),
        })
        .loose()
        .nullish(),
    })
    .loose()
    .nullish(),
});
type GenericTimelineByIdResponse = z.output<typeof GenericTimelineByIdResponseSchema>;

/**
 * A news entry or module item decoded on its own; a malformed one is skipped with one stderr
 * warning naming its issue paths, never its values.
 */
function decodeNewsPart<T>(schema: ShapeSchema<T>, value: unknown, kind: string): T | undefined {
  const result = validate(schema, value);
  if (result.success) {
    return result.data;
  }
  console.error(`bird: skipped a malformed news ${kind} (${summarizeIssues(result.error)})`);
  return undefined;
}

/** Options for news fetch methods */
interface NewsFetchOptions {
  /** Include raw GraphQL response in `_raw` field */
  includeRaw?: boolean;
  /** Also fetch related tweets for each news item */
  withTweets?: boolean;
  /** Number of tweets to fetch per news item (default: 5) */
  tweetsPerItem?: number;
  /** Filter to show only AI-curated news items */
  aiOnly?: boolean;
  /** Fetch from specific tabs only (default: all tabs) */
  tabs?: ExploreTab[];
}

export interface NewsItem {
  id: string;
  headline: string;
  category?: string;
  timeAgo?: string;
  postCount?: number;
  description?: string;
  url?: string;
  tweets?: TweetData[];
  // Raw API response can have any structure
  _raw?: any;
}

type FailedTab = { tab: ExploreTab; error: string };

type NewsResult =
  | {
      success: true;
      items: NewsItem[];
      /** The tabs that couldn't be read, each with why, when others gave the items. */
      failedTabs: FailedTab[];
    }
  | {
      success: false;
      error: string;
    };

export interface TwitterClientNewsMethods {
  getNews(count?: number, options?: NewsFetchOptions): Promise<NewsResult>;
}

export function withNews<TBase extends AbstractConstructor<TwitterClientBase>>(
  Base: TBase,
): Mixin<TBase, TwitterClientNewsMethods> {
  abstract class TwitterClientNews extends Base {
    /**
     * Fetch news and trending topics from Twitter's Explore page tabs
     */
    async getNews(count = 10, options: NewsFetchOptions = {}): Promise<NewsResult> {
      const {
        includeRaw = false,
        withTweets = false,
        tweetsPerItem = 5,
        aiOnly = false,
        tabs = ["forYou", "news", "sports", "entertainment"],
      } = options;

      const debug = process.env["BIRD_DEBUG"] === "1";

      if (debug) {
        console.error(`[getNews] Fetching from tabs: ${tabs.join(", ")}`);
      }

      let allItems: NewsItem[] = [];
      const failedTabs: FailedTab[] = [];

      // Fetch from each tab
      for (const tab of tabs) {
        const timelineId = TIMELINE_IDS[tab];
        if (!timelineId) {
          continue;
        }

        try {
          const tabItems = await this.fetchTimelineTab(tab, timelineId, count, aiOnly, includeRaw);

          // Deduplicate across tabs
          allItems = appendUnique(allItems, tabItems, (item) => item.headline);

          if (debug) {
            console.error(
              `[getNews] Tab ${tab}: found ${tabItems.length} items, total unique: ${allItems.length}`,
            );
          }

          // Stop early if we have enough
          if (allItems.length >= count) {
            break;
          }
        } catch (error) {
          if (debug) {
            console.error(`[getNews] Error fetching tab ${tab}:`, error);
          }
          // Continue with other tabs
          failedTabs.push({ tab, error: error instanceof Error ? error.message : String(error) });
        }
      }

      if (allItems.length === 0) {
        const failed = failedTabs.at(-1);
        const error = failed ? `the ${failed.tab} tab: ${failed.error}` : "No news items found";
        return { success: false, error };
      }

      // Limit to requested count
      const items = allItems.slice(0, count);

      if (withTweets) {
        await this.enrichWithTweets(items, tweetsPerItem, includeRaw);
      }

      return { success: true, items, failedTabs };
    }

    /**
     * Fetch a specific timeline tab using GenericTimelineById
     */
    private async fetchTimelineTab(
      tabName: string,
      timelineId: string,
      maxCount: number,
      aiOnly: boolean,
      includeRaw: boolean,
    ): Promise<NewsItem[]> {
      const queryId = await this.getQueryId("GenericTimelineById");
      const features = buildExploreFeatures();

      const variables = {
        timelineId: timelineId,
        count: maxCount * 2, // Fetch more to account for filtering
        includePromotedContent: false,
      };

      const params = new URLSearchParams({
        variables: JSON.stringify(variables),
        features: JSON.stringify(features),
      });

      const url = `${TWITTER_API_BASE}/${queryId}/GenericTimelineById?${params.toString()}`;

      const response = await this.fetchWithTimeout(url, {
        method: "GET",
        headers: this.getHeaders(),
      });

      if (!response.ok) {
        const text = await response.text();
        throw new Error(`HTTP ${response.status}: ${text.slice(0, 200)}`);
      }

      const data = await decodeResponse(
        response,
        GenericTimelineByIdResponseSchema,
        "GenericTimelineById",
      );

      // Debug: save response if BIRD_DEBUG_JSON is set
      if (process.env["BIRD_DEBUG_JSON"]) {
        const fs = await import("node:fs/promises");
        const debugPath = process.env["BIRD_DEBUG_JSON"].replace(".json", `-${tabName}.json`);
        await fs.writeFile(debugPath, JSON.stringify(data, null, 2)).catch(() => {});
      }

      if (data.errors && data.errors.length > 0) {
        throw new Error(data.errors.map((e) => e.message).join("; "));
      }

      // Parse timeline response
      return this.parseTimelineTabItems(data, tabName, maxCount, aiOnly, includeRaw);
    }

    /**
     * Parse items from a GenericTimelineById response
     */
    private parseTimelineTabItems(
      data: GenericTimelineByIdResponse,
      source: string,
      maxCount: number,
      aiOnly: boolean,
      includeRaw: boolean,
    ): NewsItem[] {
      const items: NewsItem[] = [];
      const seenHeadlines = new Set<string>();

      // Navigate to timeline instructions
      const timeline = data.data?.timeline?.timeline;
      if (!timeline) {
        return [];
      }

      const instructions = timeline.instructions || [];

      for (const instruction of instructions) {
        const entries = instruction.entries ?? (instruction.entry ? [instruction.entry] : []);
        if (entries.length === 0) {
          continue;
        }

        for (const rawEntry of entries) {
          if (items.length >= maxCount) {
            break;
          }

          const entry = decodeNewsPart(NewsTimelineEntrySchema, rawEntry, "entry");
          const content = entry?.content;
          if (!entry || !content) {
            continue;
          }

          // Handle TimelineTimelineItem (single trend item)
          if (content.itemContent) {
            const newsItem = this.parseNewsItemFromContent(
              content.itemContent,
              entry.entryId,
              source,
              seenHeadlines,
              aiOnly,
              includeRaw,
            );

            if (newsItem) {
              items.push(newsItem);
            }
          }

          // Handle TimelineTimelineModule (multiple items)
          const itemsArray = content.items || [];

          for (const rawModuleItem of itemsArray) {
            if (items.length >= maxCount) {
              break;
            }

            const moduleItem = decodeNewsPart(NewsModuleItemSchema, rawModuleItem, "module item");

            // Structure can be moduleItem.itemContent OR moduleItem.item.itemContent
            const itemContent = moduleItem?.itemContent || moduleItem?.item?.itemContent;
            if (!itemContent) {
              continue;
            }

            const newsItem = this.parseNewsItemFromContent(
              itemContent,
              entry.entryId,
              source,
              seenHeadlines,
              aiOnly,
              includeRaw,
            );

            if (newsItem) {
              items.push(newsItem);
            }
          }
        }
      }

      return items;
    }

    private parseNewsItemFromContent(
      itemContent: NewsItemContent,
      entryId: string | null | undefined,
      source: string,
      seenHeadlines: Set<string>,
      aiOnly: boolean,
      includeRaw: boolean,
    ): NewsItem | null {
      const headline = itemContent.name || itemContent.title;

      if (!headline) {
        return null;
      }

      const trendMetadata = itemContent.trend_metadata;
      const trendUrl = (itemContent.trend_url?.url || trendMetadata?.url?.url) ?? undefined;

      // Detect AI news by characteristics:
      // 1. Full sentence headlines (contains spaces and is longer)
      // 2. Has social_context with "News" category
      // 3. Or explicitly marked as is_ai_trend
      const socialContext = itemContent.social_context?.text || "";
      const hasNewsCategory = socialContext.includes("News") || socialContext.includes("hours ago");
      const isFullSentence = headline.split(" ").length >= 5; // AI news are full sentences
      const isExplicitlyAiTrend = itemContent.is_ai_trend === true;

      const isAiNews = isExplicitlyAiTrend || (isFullSentence && hasNewsCategory);

      // Filter AI trends if aiOnly is enabled
      if (aiOnly && !isAiNews) {
        return null;
      }

      if (seenHeadlines.has(headline)) {
        return null;
      }

      seenHeadlines.add(headline);

      // Parse social context for metadata: each "·"-separated part is a time, a post count, or
      // the category, and the last part of each kind wins.
      const socialText = itemContent.social_context?.text;
      const parts = socialText ? socialText.split("·").map((s) => s.trim()) : [];
      const timeAgo = parts.findLast((part) => part.includes("ago"));
      const postCountPart = parts.findLast(
        (part) => !part.includes("ago") && POST_COUNT_REGEX.test(part),
      );
      const socialCategory =
        parts.findLast((part) => !part.includes("ago") && !POST_COUNT_REGEX.test(part)) ??
        "Trending";

      // Trend metadata's post count overrides the social context's
      const metaDescription = trendMetadata?.meta_description;
      const postCount =
        (metaDescription ? parsePostCount(metaDescription) : undefined) ??
        (postCountPart === undefined ? undefined : parsePostCount(postCountPart));

      const category =
        trendMetadata?.domain_context &&
        (socialCategory === "Trending" || socialCategory === "News")
          ? trendMetadata.domain_context
          : socialCategory;

      return {
        id: trendUrl ?? (entryId ? `${entryId}-${headline}` : `${source}-${headline}`),
        headline,
        category: isAiNews ? `AI · ${category}` : category,
        timeAgo,
        postCount,
        description: itemContent.description ?? undefined,
        url: trendUrl,
        ...(includeRaw ? { _raw: itemContent } : {}),
      };
    }

    private async enrichWithTweets(
      items: NewsItem[],
      tweetsPerItem: number,
      includeRaw: boolean,
    ): Promise<void> {
      const debug = process.env["BIRD_DEBUG"] === "1";

      for (const item of items) {
        try {
          const searchQuery = item.headline;
          if (!searchQuery) {
            continue;
          }

          // Use the search method if available (requires search mixin)
          if ("search" in this && typeof (this as { search?: unknown }).search === "function") {
            const result = await (
              this as {
                search: (q: string, c: number, o: { includeRaw: boolean }) => Promise<SearchResult>;
              }
            ).search(searchQuery, tweetsPerItem, { includeRaw });

            if (result.success && result.tweets) {
              item.tweets = result.tweets;
            }
          }
        } catch {
          if (debug) {
            console.error("[getNews] Failed to enrich item with tweets:", item.headline);
          }
        }
      }
    }
  }

  return TwitterClientNews;
}
