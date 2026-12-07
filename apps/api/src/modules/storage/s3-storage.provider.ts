import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import type { Env } from "../../env";
import { assertSafeKey, keyFromBase, PRIVATE_PREFIX, type StorageProvider, type StorageUploadInput, type StorageUploadResult } from "./storage.provider";

/**
 * Cloudflare R2 through its S3 API. Copied from the agent repo's `S3StorageProvider` (same client settings: path-style,
 * custom endpoint); R2 ignores the region, which must still be set, and "auto" is what Cloudflare documents.
 * MOCKED until an R2 bucket and keys exist: dev and tests use LocalStorageProvider.
 */
export class S3StorageProvider implements StorageProvider {
  readonly providerName = "s3-compatible" as const;
  private readonly client: S3Client;

  constructor(private readonly env: Env) {
    this.client = new S3Client({
      region: "auto",
      endpoint: env.R2_ENDPOINT,
      forcePathStyle: true,
      credentials: { accessKeyId: env.R2_ACCESS_KEY_ID ?? "", secretAccessKey: env.R2_SECRET_ACCESS_KEY ?? "" },
    });
  }

  bucketName(): string {
    return this.env.R2_BUCKET ?? "";
  }

  /** Private keys go to the private bucket, which has no public URL. */
  private bucketFor(key: string): string {
    return key.startsWith(PRIVATE_PREFIX) ? (this.env.R2_PRIVATE_BUCKET ?? "") : this.bucketName();
  }

  async upload(input: StorageUploadInput): Promise<StorageUploadResult> {
    assertSafeKey(input.key);
    const result = await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucketFor(input.key),
        Key: input.key,
        Body: input.body,
        ContentType: input.contentType,
        ContentLength: input.contentLength,
        Metadata: input.metadata,
        CacheControl: input.key.startsWith(PRIVATE_PREFIX) ? "private, no-store" : "public, max-age=31536000, immutable",
      }),
    );
    return { key: input.key, bucket: this.bucketFor(input.key), provider: this.providerName, etag: result.ETag };
  }

  async delete(key: string): Promise<void> {
    assertSafeKey(key);
    await this.client.send(new DeleteObjectCommand({ Bucket: this.bucketFor(key), Key: key }));
  }

  async read(key: string): Promise<Buffer | null> {
    assertSafeKey(key);
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucketFor(key), Key: key }));
      return r.Body ? Buffer.from(await r.Body.transformToByteArray()) : null;
    } catch (err) {
      if (err instanceof NoSuchKey) return null;
      throw err;
    }
  }

  publicUrl(key: string): string {
    return `${this.env.STORAGE_PUBLIC_URL!.replace(/\/$/, "")}/${key}`;
  }

  keyFromUrl(url: string): string | null {
    return keyFromBase(this.env.STORAGE_PUBLIC_URL!, url);
  }
}
