import { uniq } from "es-toolkit";
import { renderContentState } from "./content-state.js";
import type { GraphqlTweetResult } from "./graphql-schemas.js";

export function firstText(...values: Array<string | undefined | null>): string | undefined {
  for (const value of values) {
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (trimmed) {
        return trimmed;
      }
    }
  }
  return undefined;
}

/** The article fields whose string values `collectTextFields` gathers. */
const ARTICLE_TEXT_KEYS: ReadonlySet<string> = new Set(["text", "title"]);

function collectTextFields(value: unknown, keys: ReadonlySet<string>): string[] {
  if (!value || typeof value === "string") {
    return [];
  }

  if (Array.isArray(value)) {
    return value.flatMap((item) => collectTextFields(item, keys));
  }

  if (typeof value === "object") {
    return Object.entries(value as Record<string, unknown>).flatMap(([key, nested]) => {
      if (keys.has(key) && typeof nested === "string") {
        const trimmed = nested.trim();
        return trimmed ? [trimmed] : [];
      }
      return collectTextFields(nested, keys);
    });
  }

  return [];
}

export function extractArticleText(result: GraphqlTweetResult | undefined): string | undefined {
  const article = result?.article;
  if (!article) {
    return undefined;
  }

  const articleResult = article.article_results?.result ?? article;
  if (process.env["BIRD_DEBUG_ARTICLE"] === "1") {
    console.error(
      "[bird][debug][article] payload:",
      JSON.stringify(
        {
          rest_id: result?.rest_id,
          article: articleResult,
          note_tweet: result?.note_tweet?.note_tweet_results?.result ?? null,
        },
        null,
        2,
      ),
    );
  }

  const title = firstText(articleResult.title, article.title);

  // Try to render from rich content_state first (Draft.js format with blocks + entityMap)
  // This preserves code blocks, embedded tweets, markdown, etc.
  const contentState = article.article_results?.result?.content_state;
  const richBody = renderContentState(contentState);
  if (richBody) {
    // Rich content found - prepend title if not already included
    if (title) {
      const normalizedTitle = title.trim();
      const trimmedBody = richBody.trimStart();
      const headingMatches = [
        `# ${normalizedTitle}`,
        `## ${normalizedTitle}`,
        `### ${normalizedTitle}`,
      ];
      const hasTitle =
        trimmedBody === normalizedTitle ||
        trimmedBody.startsWith(`${normalizedTitle}\n`) ||
        headingMatches.some((heading) => trimmedBody.startsWith(heading));
      if (!hasTitle) {
        return `${title}\n\n${richBody}`;
      }
    }
    return richBody;
  }

  // Fallback to plain text extraction for articles without rich content_state
  const plainBody = firstText(
    articleResult.plain_text,
    article.plain_text,
    articleResult.body?.text,
    articleResult.body?.richtext?.text,
    articleResult.body?.rich_text?.text,
    articleResult.content?.text,
    articleResult.content?.richtext?.text,
    articleResult.content?.rich_text?.text,
    articleResult.text,
    articleResult.richtext?.text,
    articleResult.rich_text?.text,
    article.body?.text,
    article.body?.richtext?.text,
    article.body?.rich_text?.text,
    article.content?.text,
    article.content?.richtext?.text,
    article.content?.rich_text?.text,
    article.text,
    article.richtext?.text,
    article.rich_text?.text,
  );

  const distinctBody =
    plainBody && title && plainBody.trim() === title.trim() ? undefined : plainBody;
  const body = distinctBody ?? collectedArticleBody(articleResult, article, title);

  if (title && body && !body.startsWith(title)) {
    return `${title}\n\n${body}`;
  }

  return body ?? title;
}

/** The article's text and title fields joined, minus the title, for articles with no body field. */
function collectedArticleBody(
  articleResult: unknown,
  article: unknown,
  title: string | undefined,
): string | undefined {
  const unique = uniq([
    ...collectTextFields(articleResult, ARTICLE_TEXT_KEYS),
    ...collectTextFields(article, ARTICLE_TEXT_KEYS),
  ]);
  const filtered = title ? unique.filter((value) => value !== title) : unique;
  return filtered.length > 0 ? filtered.join("\n\n") : undefined;
}

function extractNoteTweetText(result: GraphqlTweetResult | undefined): string | undefined {
  const note = result?.note_tweet?.note_tweet_results?.result;
  if (!note) {
    return undefined;
  }

  return firstText(
    note.text,
    note.richtext?.text,
    note.rich_text?.text,
    note.content?.text,
    note.content?.richtext?.text,
    note.content?.rich_text?.text,
  );
}

export function extractTweetText(result: GraphqlTweetResult | undefined): string | undefined {
  return (
    extractArticleText(result) ??
    extractNoteTweetText(result) ??
    firstText(result?.legacy?.full_text)
  );
}

export function extractArticleMetadata(
  result: GraphqlTweetResult | undefined,
): { title: string; previewText?: string } | undefined {
  const article = result?.article;
  if (!article) {
    return undefined;
  }

  const articleResult = article.article_results?.result ?? article;
  const title = firstText(articleResult.title, article.title);
  if (!title) {
    return undefined;
  }

  // preview_text is available in home timeline responses
  const previewText = firstText(articleResult.preview_text, article.preview_text);

  return { title, previewText };
}
