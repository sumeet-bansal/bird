import type { ContentBlock, ContentState, ContentStateEntityValue } from "./graphql-schemas.js";

// ============================================================================
// Draft.js Content State Parser for Long-form Tweets (X Articles)
// ============================================================================

/**
 * Renders a Draft.js content_state into readable markdown/text format.
 * Handles blocks (paragraphs, headers, lists) and entities (code blocks, links, tweets, dividers).
 */
export function renderContentState(
  contentState: ContentState | null | undefined,
): string | undefined {
  if (!contentState?.blocks || contentState.blocks.length === 0) {
    return undefined;
  }

  // Build entity lookup map from array/object formats
  const rawEntityMap = contentState.entityMap ?? [];
  const entityMap = new Map<number, ContentStateEntityValue>(
    Array.isArray(rawEntityMap)
      ? rawEntityMap.flatMap((entry): Array<[number, ContentStateEntityValue]> => {
          const key = Number.parseInt(entry.key ?? "", 10);
          return !Number.isNaN(key) && entry.value ? [[key, entry.value]] : [];
        })
      : Object.entries(rawEntityMap).flatMap(
          ([key, value]): Array<[number, ContentStateEntityValue]> => {
            const keyNumber = Number.parseInt(key, 10);
            return Number.isNaN(keyNumber) ? [] : [[keyNumber, value]];
          },
        ),
  );

  // An ordered-list item's number is its position in the current run of consecutive
  // ordered-list items; any other block ends the run.
  let orderedListCounter = 0;
  const outputLines = contentState.blocks.flatMap((block) => {
    orderedListCounter = block.type === "ordered-list-item" ? orderedListCounter + 1 : 0;
    const line = renderBlockLine(block, entityMap, orderedListCounter);
    return line ? [line] : [];
  });

  const result = outputLines.join("\n\n");
  return result.trim() || undefined;
}

/** One block's output line, or undefined when it renders nothing. */
function renderBlockLine(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
  orderedListNumber: number,
): string | undefined {
  switch (block.type) {
    case "unstyled":
      // Plain paragraph - just output text with any inline formatting
      return renderBlockText(block, entityMap) || undefined;
    case "header-one":
      return prefixed("# ", renderBlockText(block, entityMap));
    case "header-two":
      return prefixed("## ", renderBlockText(block, entityMap));
    case "header-three":
      return prefixed("### ", renderBlockText(block, entityMap));
    case "unordered-list-item":
      return prefixed("- ", renderBlockText(block, entityMap));
    case "ordered-list-item":
      return prefixed(`${orderedListNumber}. `, renderBlockText(block, entityMap));
    case "blockquote":
      return prefixed("> ", renderBlockText(block, entityMap));
    case "atomic":
      // Atomic blocks are placeholders for embedded entities
      return renderAtomicBlock(block, entityMap) || undefined;
    case null:
    case undefined:
    default:
      // Fallback: just output the text
      return renderBlockText(block, entityMap) || undefined;
  }
}

function prefixed(prefix: string, text: string): string | undefined {
  return text ? `${prefix}${text}` : undefined;
}

function entityAt(
  entityMap: Map<number, ContentStateEntityValue>,
  key: number | null | undefined,
): ContentStateEntityValue | undefined {
  return typeof key === "number" ? entityMap.get(key) : undefined;
}

/**
 * Renders text content of a block, applying inline link entities.
 */
function renderBlockText(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
): string {
  // Handle LINK entities by appending URL in markdown format
  // Process in reverse order to not mess up offsets
  const linkRanges = (block.entityRanges ?? [])
    .filter((range) => {
      const entity = entityAt(entityMap, range.key);
      return entity?.type === "LINK" && entity.data?.url;
    })
    .toSorted((a, b) => (b.offset ?? 0) - (a.offset ?? 0));

  const text = linkRanges.reduce((current, range) => {
    const entity = entityAt(entityMap, range.key);
    if (entity?.data?.url && typeof range.offset === "number" && typeof range.length === "number") {
      const linkText = current.slice(range.offset, range.offset + range.length);
      const markdownLink = `[${linkText}](${entity.data.url})`;
      return (
        current.slice(0, range.offset) + markdownLink + current.slice(range.offset + range.length)
      );
    }
    return current;
  }, block.text ?? "");

  return text.trim();
}

/**
 * Renders an atomic block by looking up its entity and returning appropriate content.
 */
function renderAtomicBlock(
  block: ContentBlock,
  entityMap: Map<number, ContentStateEntityValue>,
): string | undefined {
  const firstRange = block.entityRanges?.[0];
  if (!firstRange) {
    return undefined;
  }

  const entity = entityAt(entityMap, firstRange.key);

  if (!entity) {
    return undefined;
  }

  switch (entity.type) {
    case "MARKDOWN":
      // Code blocks and other markdown content - output as-is
      return entity.data?.markdown?.trim();

    case "DIVIDER":
      return "---";

    case "TWEET":
      if (entity.data?.tweetId) {
        return `[Embedded Tweet: https://x.com/i/status/${entity.data.tweetId}]`;
      }
      return undefined;

    case "LINK":
      if (entity.data?.url) {
        return `[Link: ${entity.data.url}]`;
      }
      return undefined;

    case "IMAGE":
      // Images in atomic blocks - could extract URL if available
      return "[Image]";

    case null:
    case undefined:
    default:
      return undefined;
  }
}
