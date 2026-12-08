import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, resolve, sep } from "node:path";
import type { Env } from "../../env";
import { assertSafeKey, keyFromBase, type StorageProvider, type StorageUploadInput, type StorageUploadResult } from "./storage.provider";

/** Files in a folder on this machine, served by FilesController. The stand-in for S3-compatible storage in dev and tests. */
export class LocalStorageProvider implements StorageProvider {
  readonly providerName = "local" as const;
  readonly root: string;
  private readonly base: string;

  constructor(env: Env) {
    this.root = resolve(env.STORAGE_LOCAL_DIR);
    this.base = env.STORAGE_PUBLIC_URL ?? `${env.API_PUBLIC_URL.replace(/\/$/, "")}/api/v1/files`;
  }

  bucketName(): string {
    return this.root;
  }

  /** The file for a key; never outside the root. */
  path(key: string): string {
    assertSafeKey(key);
    const p = resolve(this.root, key);
    if (!p.startsWith(this.root + sep)) throw new Error(`Unsafe storage key: ${key}`);
    return p;
  }

  async upload(input: StorageUploadInput): Promise<StorageUploadResult> {
    const p = this.path(input.key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, input.body);
    return { key: input.key, bucket: this.root, provider: this.providerName };
  }

  async read(key: string): Promise<Buffer | null> {
    try {
      return await readFile(this.path(key));
    } catch {
      return null;
    }
  }

  async delete(key: string): Promise<void> {
    await rm(this.path(key), { force: true });
  }

  publicUrl(key: string): string {
    return `${this.base}/${key}`;
  }

  keyFromUrl(url: string): string | null {
    return keyFromBase(this.base, url);
  }
}
