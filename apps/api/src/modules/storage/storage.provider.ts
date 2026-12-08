/**
 * Object storage, after the agent repo's `modules/storage/storage.provider.ts`: the same upload/delete contract, plus the
 * public URL of a stored object (logos are shown on public booking pages, so they need a plain URL, not a signed one).
 */
export interface StorageUploadInput {
  key: string;
  body: Buffer;
  contentType: string;
  contentLength: number;
  metadata?: Record<string, string>;
}

export interface StorageUploadResult {
  key: string;
  bucket: string;
  provider: string;
  etag?: string;
}

export interface StorageProvider {
  providerName: "s3-compatible" | "local";
  bucketName(): string;
  upload(input: StorageUploadInput): Promise<StorageUploadResult>;
  delete(key: string): Promise<void>;
  /** The object's bytes, or null when there is none. Private files are only ever read through here. */
  read(key: string): Promise<Buffer | null>;
  /** The URL anyone can load the object from (never for keys under PRIVATE_PREFIX). */
  publicUrl(key: string): string;
  /** The key behind a URL this provider made, or null for anything else (an old URL, another host). */
  keyFromUrl(url: string): string | null;
}

export const STORAGE = Symbol("STORAGE");

/**
 * Keys under this prefix are private (client photos, consent forms, documents): never served by a public URL, only
 * through the API to someone allowed to see that client. In S3 storage they live in a separate bucket with no public access.
 */
export const PRIVATE_PREFIX = "private/";

/** Keys are ours (tenant id + random name), but a key is also a path for the local provider: refuse anything odd. */
export const SAFE_KEY = /^[a-z0-9][a-z0-9/_.-]{0,255}$/;
export function assertSafeKey(key: string): void {
  if (!SAFE_KEY.test(key) || key.split("/").some((p) => p === "" || p === "." || p === "..")) throw new Error(`Unsafe storage key: ${key}`);
}

export function keyFromBase(base: string, url: string): string | null {
  const prefix = base.endsWith("/") ? base : `${base}/`;
  if (!url.startsWith(prefix)) return null;
  const key = url.slice(prefix.length);
  return SAFE_KEY.test(key) && !key.split("/").some((p) => p === "" || p === "." || p === "..") ? key : null;
}
