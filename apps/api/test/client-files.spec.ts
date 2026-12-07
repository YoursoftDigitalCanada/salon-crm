import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, ORIGIN, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-client-files-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const PDF = Buffer.from("%PDF-1.7\n1 0 obj\n");
const pad = (head: Buffer, size: number) => Buffer.concat([head, Buffer.alloc(size - head.length, 1)]);

async function upload(token: string | undefined, clientId: string, kind: string, parts: { field: string; data: Buffer }[]) {
  const boundary = "----salontest" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.field}"; filename="x.bin"\r\nContent-Type: application/octet-stream\r\n\r\n`), p.data, Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  const r = await h.app.inject({
    method: "POST",
    url: `/api/v1/clients/${clientId}/files?kind=${kind}`,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}`, origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: Buffer.concat(chunks),
  });
  return { status: r.statusCode, body: r.json() };
}
const put = (token: string, clientId: string, kind: string, data: Buffer) => upload(token, clientId, kind, [{ field: "file", data }]);
const open = (url: string) => h.app.inject({ method: "GET", url: url.replace("http://api.test", "") });
const client = async (token: string, firstName = "Neha") => (await call(h, "POST", "/clients", { token, body: { firstName } })).body.id as string;
const stored = (tenantId: string, clientId: string) => {
  const d = join(dir, "private", "tenants", tenantId, "clients", clientId);
  return existsSync(d) ? readdirSync(d) : [];
};

describe("client files and photos", () => {
  it("uploads a before photo and a consent PDF, lists them newest first, and opens them only through a signed link", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const c = await client(o.token);
    const photo = await put(o.token, c, "photo_before", pad(PNG, 2048));
    expect(photo.status).toBe(201);
    expect(photo.body).toMatchObject({ kind: "photo_before", contentType: "image/png" });
    const pdf = await put(o.token, c, "consent", PDF);
    expect(pdf.body).toMatchObject({ kind: "consent", contentType: "application/pdf" });
    expect(stored(t, c)).toHaveLength(2);

    const listed = (await call(h, "GET", `/clients/${c}/files`, { token: o.token })).body.data;
    expect(listed.map((f: { id: string }) => f.id)).toEqual([pdf.body.id, photo.body.id]);

    const r = await open(photo.body.url);
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("image/png");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.headers["cache-control"]).toBe("private, max-age=3600");
    expect(r.rawPayload.equals(pad(PNG, 2048))).toBe(true);
    expect((await open(pdf.body.url)).headers["content-type"]).toBe("application/pdf");

    // The public files route never serves private files, even with the exact key.
    const key = `private/tenants/${t}/clients/${c}/${stored(t, c).find((f) => f.endsWith(".png"))}`;
    expect((await h.app.inject({ method: "GET", url: `/api/v1/files/${key}` })).statusCode).toBe(404);
  });

  it("signed links: a changed signature, another file's link, a swapped salon or an expired link are 404", async () => {
    const o = await register(h);
    const c = await client(o.token);
    const a = (await put(o.token, c, "photo_after", PNG)).body;
    const b = (await put(o.token, c, "photo_after", PNG)).body;
    const u = new URL(a.url);
    const sig = u.searchParams.get("s")!;
    const variants = [
      a.url.replace(sig, sig.slice(0, -2) + (sig.endsWith("AA") ? "BB" : "AA")),
      a.url.replace(a.id, b.id),
      a.url.replace(/t=[^&]+/, `t=${(await register(h)).body.tenant.id}`),
      a.url.replace(/e=\d+/, `e=${Date.now() - 1000}`),
      a.url.replace(/&s=[^&]+/, ""),
      a.url.replace(/t=[^&]+/, "t=not-a-uuid"),
    ];
    for (const v of variants) expect([v, (await open(v)).statusCode]).toEqual([v, 404]);
    expect((await open(a.url)).statusCode).toBe(200);
  });

  it("refuses wrong types, disguised files, PDFs as photos, empty and oversized files, and bad kinds", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const c = await client(o.token);
    const err = async (kind: string, data: Buffer) => {
      const r = await put(o.token, c, kind, data);
      return [r.status, r.body.error.fields?.file?.[0] ?? Object.keys(r.body.error.fields ?? {})[0]];
    };
    expect(await err("doc", Buffer.from("GIF89a"))).toEqual([400, "Use a PNG, JPG, WebP or PDF file"]);
    expect(await err("doc", Buffer.from("<svg onload=alert(1)>"))).toEqual([400, "Use a PNG, JPG, WebP or PDF file"]);
    expect(await err("photo_before", PDF)).toEqual([400, "Before and after photos must be images"]);
    expect(await err("doc", Buffer.alloc(0))).toEqual([400, "Choose a file to upload"]);
    expect(await err("doc", pad(PDF, 10 * 1024 * 1024 + 1))).toEqual([400, "A file can be at most 10 MB"]);
    expect(await err("selfie", PNG)).toEqual([400, "kind"]);
    expect((await upload(o.token, c, "doc", [{ field: "logo", data: PNG }])).body.error.fields.file[0]).toBe("Choose a file to upload");
    expect(stored(t, c)).toEqual([]);
    // Exactly 10 MB is fine.
    expect((await put(o.token, c, "doc", pad(PDF, 10 * 1024 * 1024))).status).toBe(201);
  });

  it("removing a file deletes the stored bytes and kills its link; a removed client's files stop opening", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const c = await client(o.token);
    const f = (await put(o.token, c, "photo_before", PNG)).body;
    const g = (await put(o.token, c, "photo_after", PNG)).body;
    expect((await call(h, "DELETE", `/clients/${c}/files/${f.id}`, { token: o.token })).status).toBe(204);
    expect(stored(t, c)).toHaveLength(1);
    expect((await open(f.url)).statusCode).toBe(404);
    expect((await call(h, "DELETE", `/clients/${c}/files/${f.id}`, { token: o.token })).status).toBe(404);
    expect((await call(h, "GET", `/clients/${c}/files`, { token: o.token })).body.data).toHaveLength(1);
    const audit = await h.owner.query("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'client.file.%' ORDER BY created_at", [t]);
    expect(audit.rows.map((r) => r.action)).toEqual(["client.file.create", "client.file.create", "client.file.delete"]);

    await call(h, "DELETE", `/clients/${c}`, { token: o.token });
    expect((await open(g.url)).statusCode).toBe(404);
    expect((await put(o.token, c, "doc", PNG)).status).toBe(404);
  });

  it("staff see files of their own clients only and upload nothing; no token is 401; other salons get 404", async () => {
    const o = await register(h);
    const c = await client(o.token);
    const f = (await put(o.token, c, "photo_before", PNG)).body;
    const staff = await joinAs(h, o.token, "staff");
    expect((await call(h, "GET", `/clients/${c}/files`, { token: staff.token })).status).toBe(404);
    expect((await put(staff.token, c, "doc", PNG)).status).toBe(403);
    expect((await upload(undefined, c, "doc", [{ field: "file", data: PNG }])).status).toBe(401);
    const outsider = await register(h);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/clients/${c}/files` },
      { method: "DELETE", url: `/clients/${c}/files/${f.id}` },
    ]);
    expect((await put(outsider.token, c, "doc", PNG)).status).toBe(404);
    expect(stored(o.body.tenant.id, c)).toHaveLength(1);
  });
});
