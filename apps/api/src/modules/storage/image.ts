/**
 * What an uploaded image really is, from its first bytes: the browser's Content-Type is only a claim. Pronto's logo route
 * allows PNG, JPEG, WebP and SVG up to 2 MB; SVG is left out here because an SVG is a document that can carry script, and
 * ours are served from our own domain.
 */
export const IMAGE_TYPES = { png: "image/png", jpg: "image/jpeg", webp: "image/webp" } as const;
export type ImageExt = keyof typeof IMAGE_TYPES;
export const LOGO_MAX_BYTES = 2 * 1024 * 1024;

export function sniffImage(b: Buffer): ImageExt | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "jpg";
  if (b.length >= 12 && b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "webp";
  return null;
}
