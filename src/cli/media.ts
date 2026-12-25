import { readFileSync } from "node:fs";

export type MediaSpec = { path: string; alt?: string; mime: string; buffer: Buffer };

function detectMime(path: string): string | null {
  const ext = path.toLowerCase();
  if (ext.endsWith(".jpg") || ext.endsWith(".jpeg")) {
    return "image/jpeg";
  }
  if (ext.endsWith(".png")) {
    return "image/png";
  }
  if (ext.endsWith(".webp")) {
    return "image/webp";
  }
  if (ext.endsWith(".gif")) {
    return "image/gif";
  }
  if (ext.endsWith(".mp4") || ext.endsWith(".m4v")) {
    return "video/mp4";
  }
  if (ext.endsWith(".mov")) {
    return "video/quicktime";
  }
  return null;
}

export function loadMedia(opts: { media: string[]; alts: string[] }): MediaSpec[] {
  if (opts.media.length === 0) {
    return [];
  }
  const specs = opts.media.map((path, index): MediaSpec => {
    const mime = detectMime(path);
    if (!mime) {
      throw new Error(
        `Unsupported media type for ${path}. Supported: jpg, jpeg, png, webp, gif, mp4, mov`,
      );
    }
    const buffer = readFileSync(path);
    return { path, mime, buffer, alt: opts.alts[index] };
  });

  const videoCount = specs.filter((m) => m.mime.startsWith("video/")).length;
  if (videoCount > 1) {
    throw new Error("Only one video can be attached");
  }
  if (videoCount === 1 && specs.length > 1) {
    throw new Error("Video cannot be combined with other media");
  }
  if (specs.length > 4) {
    throw new Error("Maximum 4 media attachments");
  }
  return specs;
}
