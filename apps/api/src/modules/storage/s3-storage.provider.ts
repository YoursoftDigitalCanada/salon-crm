import { DeleteObjectCommand, GetObjectCommand, NoSuchKey, PutObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { type Env, s3Settings, type S3Settings } from "../../env";
import { assertSafeKey, keyFromBase, PRIVATE_PREFIX, type StorageProvider, type StorageUploadInput, type StorageUploadResult } from "./storage.provider";

/**
 * Any S3-compatible object store (STORAGE_DRIVER=s3, or its alias r2; PLAN.md review log #80): the Canadian server
 * provider's storage, AWS S3, MinIO, R2 and the like. Copied from the agent repo's `S3StorageProvider` (same client
 * settings: custom endpoint, path-style unless on AWS itself). Settings: the S3_* variables, or only the R2_* names (s3Settings).
 * MOCKED until a bucket and keys exist: dev and tests use LocalStorageProvider.
 */
export class S3StorageProvider implements StorageProvider {
  readonly providerName = "s3-compatible" as const;
  private readonly client: S3Client;
  readonly settings: S3Settings;

  constructor(private readonly env: Env) {
    this.settings = s3Settings(env);
    this.client = new S3Client({
      region: this.settings.region,
      endpoint: this.settings.endpoint,
      forcePathStyle: this.settings.forcePathStyle,
      credentials: { accessKeyId: this.settings.accessKeyId ?? "", secretAccessKey: this.settings.secretAccessKey ?? "" },
    });
  }

  bucketName(): string {
    return this.settings.bucket ?? "";
  }

  /** Private keys go to the private bucket, which has no public URL. */
  private bucketFor(key: string): string {
    return key.startsWith(PRIVATE_PREFIX) ? (this.settings.privateBucket ?? "") : this.bucketName();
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
