// Phase 17 (PLAN.md review log #80): the generic S3-compatible storage driver. STORAGE_DRIVER=s3 with S3_* variables;
// r2 and the R2_* names keep working as aliases; the region is the provider's own (no hard-coded "auto" for s3).
import { s3Settings } from "../src/env";
import { S3StorageProvider } from "../src/modules/storage/s3-storage.provider";
import { testEnv } from "./support";

const S3 = {
  S3_ENDPOINT: "https://s3.ca-east.example.test",
  S3_REGION: "ca-east-1",
  S3_BUCKET: "pub",
  S3_PRIVATE_BUCKET: "priv",
  S3_ACCESS_KEY_ID: "AKIATEST",
  S3_SECRET_ACCESS_KEY: "secret",
  STORAGE_PUBLIC_URL: "https://files.example.test",
};

describe("STORAGE_DRIVER=s3", () => {
  it("needs region, both buckets, keys and the public URL, named by their S3_* names (the endpoint only off AWS)", () => {
    expect(() => testEnv({ STORAGE_DRIVER: "s3" })).toThrow(/^S3_REGION, S3_BUCKET, S3_PRIVATE_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY, STORAGE_PUBLIC_URL required when STORAGE_DRIVER=s3$/);
    const { S3_ENDPOINT: _e, ...aws } = S3;
    expect(testEnv({ STORAGE_DRIVER: "s3", ...aws }).STORAGE_DRIVER).toBe("s3");
    const { S3_REGION: _r, ...noRegion } = S3;
    expect(() => testEnv({ STORAGE_DRIVER: "s3", ...noRegion })).toThrow(/^S3_REGION required when STORAGE_DRIVER=s3$/);
    expect(testEnv({ STORAGE_DRIVER: "s3", ...S3 }).STORAGE_DRIVER).toBe("s3");
  });

  it("uses the provider's own region and path-style addressing by default; S3_FORCE_PATH_STYLE=false turns it off", async () => {
    const p = new S3StorageProvider(testEnv({ STORAGE_DRIVER: "s3", ...S3 }));
    expect(p.settings).toEqual({ endpoint: S3.S3_ENDPOINT, region: "ca-east-1", bucket: "pub", privateBucket: "priv", accessKeyId: "AKIATEST", secretAccessKey: "secret", forcePathStyle: true });
    expect(p.bucketName()).toBe("pub");
    expect(p.publicUrl("tenants/t/logo.png")).toBe("https://files.example.test/tenants/t/logo.png");
    const client = (p as unknown as { client: { config: { region: () => Promise<string>; forcePathStyle: boolean } } }).client;
    expect(await client.config.region()).toBe("ca-east-1");
    expect(client.config.forcePathStyle).toBe(true);
    expect(s3Settings(testEnv({ STORAGE_DRIVER: "s3", ...S3, S3_FORCE_PATH_STYLE: "false" })).forcePathStyle).toBe(false);
    expect(s3Settings(testEnv({ STORAGE_DRIVER: "s3", ...S3, S3_FORCE_PATH_STYLE: "true" })).forcePathStyle).toBe(true);
    expect(() => testEnv({ S3_FORCE_PATH_STYLE: "yes" })).toThrow(/S3_FORCE_PATH_STYLE/);
  });
});

describe("Phase 17 review (finding 12)", () => {
  it("refuses one bucket for both public and private files", () => {
    expect(() => testEnv({ STORAGE_DRIVER: "s3", ...S3, S3_PRIVATE_BUCKET: "pub" })).toThrow(/^S3_BUCKET and S3_PRIVATE_BUCKET must be different buckets/);
    expect(() => testEnv({ STORAGE_DRIVER: "r2", R2_ENDPOINT: "https://a.r2.example.test", R2_BUCKET: "same", R2_PRIVATE_BUCKET: "same", R2_ACCESS_KEY_ID: "k", R2_SECRET_ACCESS_KEY: "s", STORAGE_PUBLIC_URL: "https://cdn.example.test" })).toThrow(/^R2_BUCKET and R2_PRIVATE_BUCKET must be different buckets/);
  });

  it("path style: off for AWS (no endpoint), on for an S3-compatible endpoint; S3_FORCE_PATH_STYLE overrides either", () => {
    const { S3_ENDPOINT: _e, ...aws } = S3;
    expect(s3Settings({ STORAGE_DRIVER: "s3", ...aws }).forcePathStyle).toBe(false);
    expect(s3Settings({ STORAGE_DRIVER: "s3", ...aws, S3_FORCE_PATH_STYLE: "true" }).forcePathStyle).toBe(true);
    expect(s3Settings({ STORAGE_DRIVER: "s3", ...S3 }).forcePathStyle).toBe(true);
    expect(s3Settings({ STORAGE_DRIVER: "s3", ...S3, S3_FORCE_PATH_STYLE: "false" }).forcePathStyle).toBe(false);
  });
});

describe("r2 and R2_* stay as aliases", () => {
  const R2 = { R2_ENDPOINT: "https://acc.r2.example.test", R2_BUCKET: "rpub", R2_PRIVATE_BUCKET: "rpriv", R2_ACCESS_KEY_ID: "rk", R2_SECRET_ACCESS_KEY: "rs", STORAGE_PUBLIC_URL: "https://cdn.example.test" };

  it("an existing r2 install (R2_* only, no region) still loads, with region auto", () => {
    const env = testEnv({ STORAGE_DRIVER: "r2", ...R2 });
    expect(s3Settings(env)).toEqual({ endpoint: R2.R2_ENDPOINT, region: "auto", bucket: "rpub", privateBucket: "rpriv", accessKeyId: "rk", secretAccessKey: "rs", forcePathStyle: true });
  });

  it("R2_* names are read only while no S3_* variable is set: one S3_* value and every R2_* one is ignored (no mixing)", () => {
    expect(s3Settings({ STORAGE_DRIVER: "s3", ...R2 })).toMatchObject({ endpoint: R2.R2_ENDPOINT, bucket: "rpub", privateBucket: "rpriv", accessKeyId: "rk" });
    const mixed = { STORAGE_DRIVER: "s3", ...R2, S3_REGION: "ca-1", S3_BUCKET: "new-pub" };
    expect(s3Settings({ ...mixed })).toEqual({ endpoint: undefined, region: "ca-1", bucket: "new-pub", privateBucket: undefined, accessKeyId: undefined, secretAccessKey: undefined, forcePathStyle: false });
    expect(() => testEnv(mixed)).toThrow(/^S3_PRIVATE_BUCKET, S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY required when STORAGE_DRIVER=s3$/);
    // Not even the region falls back to R2's "auto" once the S3_* family is in use.
    expect(s3Settings({ STORAGE_DRIVER: "r2", ...R2, S3_BUCKET: "x" }).region).toBeUndefined();
  });

  it("STORAGE_DRIVER=r2 is satisfied by S3_* names too", () => {
    expect(() => testEnv({ STORAGE_DRIVER: "r2", ...S3 })).not.toThrow();
    expect(s3Settings(testEnv({ STORAGE_DRIVER: "r2", ...S3 })).region).toBe("ca-east-1");
  });
});
