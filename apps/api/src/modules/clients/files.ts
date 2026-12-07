import { IMAGE_TYPES, sniffImage } from "../storage/image";

/** Client photos and documents (PLAN.md §6: files/photos before/after, consent forms). */
export const CLIENT_FILE_MAX_BYTES = 10 * 1024 * 1024;
export const FILE_TYPES = { ...IMAGE_TYPES, pdf: "application/pdf" } as const;
export type FileExt = keyof typeof FILE_TYPES;
export const FILE_KINDS = ["photo_before", "photo_after", "consent", "doc"] as const;
export type FileKind = (typeof FILE_KINDS)[number];

/** What the file really is, from its bytes. Photos must be images; consent forms and documents may also be PDFs. */
export function sniffFile(b: Buffer): FileExt | null {
  const img = sniffImage(b);
  if (img) return img;
  if (b.length >= 5 && b.toString("ascii", 0, 5) === "%PDF-") return "pdf";
  return null;
}

export const extOf = (key: string): FileExt | null => {
  const ext = key.slice(key.lastIndexOf(".") + 1);
  return ext in FILE_TYPES ? (ext as FileExt) : null;
};
