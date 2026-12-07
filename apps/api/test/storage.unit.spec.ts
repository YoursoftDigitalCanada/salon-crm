import { sniffImage } from "../src/modules/storage/image";
import { LocalStorageProvider } from "../src/modules/storage/local-storage.provider";
import { assertSafeKey, keyFromBase } from "../src/modules/storage/storage.provider";
import { testEnv } from "./support";

describe("sniffImage", () => {
  it("knows PNG, JPEG and WebP by their first bytes and nothing else", () => {
    expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe("png");
    expect(sniffImage(Buffer.from([0xff, 0xd8, 0xff, 0xdb]))).toBe("jpg");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WEBPVP8L"))).toBe("webp");
    expect(sniffImage(Buffer.from("RIFF\0\0\0\0WAVEfmt "))).toBeNull();
    expect(sniffImage(Buffer.from("GIF89a"))).toBeNull();
    expect(sniffImage(Buffer.from("<svg/>"))).toBeNull();
    expect(sniffImage(Buffer.from([0x89, 0x50, 0x4e]))).toBeNull();
    expect(sniffImage(Buffer.alloc(0))).toBeNull();
  });
});

describe("storage keys", () => {
  it("refuses keys that could leave the folder", () => {
    expect(() => assertSafeKey("tenants/abc/logo-1.png")).not.toThrow();
    for (const k of ["../x.png", "tenants/../x.png", "/etc/passwd", "tenants//x.png", "Tenants/X.png", "a\\b.png", "", "tenants/./x.png"]) expect(() => assertSafeKey(k)).toThrow();
  });
  it("maps only our own URLs back to keys", () => {
    const base = "https://cdn.example.test/salon";
    expect(keyFromBase(base, "https://cdn.example.test/salon/tenants/t/logo.png")).toBe("tenants/t/logo.png");
    expect(keyFromBase(`${base}/`, "https://cdn.example.test/salon/tenants/t/logo.png")).toBe("tenants/t/logo.png");
    expect(keyFromBase(base, "https://cdn.example.test/salonx/tenants/t/logo.png")).toBeNull();
    expect(keyFromBase(base, "https://cdn.example.test/salon/../secrets.png")).toBeNull();
    expect(keyFromBase(base, "https://elsewhere.test/logo.png")).toBeNull();
  });
  it("the local provider builds URLs under the API by default", () => {
    const p = new LocalStorageProvider(testEnv({ STORAGE_LOCAL_DIR: "/tmp/x" }));
    expect(p.publicUrl("tenants/t/a.png")).toBe("http://api.test/api/v1/files/tenants/t/a.png");
    expect(p.keyFromUrl("http://api.test/api/v1/files/tenants/t/a.png")).toBe("tenants/t/a.png");
    expect(() => p.path("../a.png")).toThrow();
  });
});

describe("storage env", () => {
  it("R2 needs its endpoint, bucket, keys and public URL", () => {
    expect(() => testEnv({ STORAGE_DRIVER: "r2" })).toThrow(/R2_ENDPOINT, R2_BUCKET, R2_PRIVATE_BUCKET, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, STORAGE_PUBLIC_URL required/);
    expect(testEnv().STORAGE_DRIVER).toBe("local");
  });
});
