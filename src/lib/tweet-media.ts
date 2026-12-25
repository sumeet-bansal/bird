import type { GraphqlMediaEntity, GraphqlTweetResult } from "./graphql-schemas.js";
import type { TweetMedia } from "./twitter-client-types.js";

export function extractMedia(result: GraphqlTweetResult | undefined): TweetMedia[] | undefined {
  // Prefer extended_entities (has video info), fall back to entities
  const rawMedia = result?.legacy?.extended_entities?.media ?? result?.legacy?.entities?.media;
  if (!rawMedia || rawMedia.length === 0) {
    return undefined;
  }

  const media = rawMedia.flatMap((item): TweetMedia[] => {
    if (!item.type || !item.media_url_https) {
      return [];
    }

    // Get dimensions from largest available size
    const sizes = item.sizes;
    const dimensions = sizes?.large ?? sizes?.medium;

    return [
      {
        type: item.type,
        url: item.media_url_https,
        ...(dimensions
          ? { width: dimensions.w ?? undefined, height: dimensions.h ?? undefined }
          : {}),
        // For thumbnails/previews
        ...(sizes?.small ? { previewUrl: `${item.media_url_https}:small` } : {}),
        ...videoFields(item),
      },
    ];
  });

  return media.length > 0 ? media : undefined;
}

/** The video URL and duration of a video or animated GIF; empty for any other media. */
function videoFields(item: GraphqlMediaEntity): Pick<TweetMedia, "videoUrl" | "durationMs"> {
  if ((item.type !== "video" && item.type !== "animated_gif") || !item.video_info?.variants) {
    return {};
  }
  // Prefer highest bitrate MP4, fall back to first MP4 when bitrate is missing.
  const mp4Variants = item.video_info.variants.filter(
    (v): v is { bitrate?: number; content_type: string; url: string } =>
      v.content_type === "video/mp4" && typeof v.url === "string",
  );
  const mp4WithBitrate = mp4Variants
    .filter(
      (v): v is { bitrate: number; content_type: string; url: string } =>
        typeof v.bitrate === "number",
    )
    .toSorted((a, b) => b.bitrate - a.bitrate);
  const selectedVariant = mp4WithBitrate[0] ?? mp4Variants[0];

  return {
    ...(selectedVariant ? { videoUrl: selectedVariant.url } : {}),
    ...(typeof item.video_info.duration_millis === "number"
      ? { durationMs: item.video_info.duration_millis }
      : {}),
  };
}
