import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { call, type Harness, joinAs, openHarness, ORIGIN, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-uploads-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]);
const JPG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
const WEBP = Buffer.concat([Buffer.from("RIFF"), Buffer.from([0, 0, 0, 0]), Buffer.from("WEBPVP8 ")]);
const pad = (head: Buffer, size: number) => Buffer.concat([head, Buffer.alloc(size - head.length, 1)]);

function form(parts: { field: string; data: Buffer; type?: string; filename?: string }[]) {
  const boundary = "----salontest" + Math.random().toString(16).slice(2);
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${p.field}"; filename="${p.filename ?? "logo.bin"}"\r\nContent-Type: ${p.type ?? "application/octet-stream"}\r\n\r\n`));
    chunks.push(p.data, Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { payload: Buffer.concat(chunks), type: `multipart/form-data; boundary=${boundary}` };
}

async function upload(token: string | undefined, parts: { field: string; data: Buffer; type?: string; filename?: string }[]) {
  const f = form(parts);
  const r = await h.app.inject({
    method: "POST",
    url: "/api/v1/business/logo",
    headers: { "content-type": f.type, origin: ORIGIN, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    payload: f.payload,
  });
  return { status: r.statusCode, body: r.json() };
}
const logo = (token: string, data: Buffer, type = "image/png") => upload(token, [{ field: "logo", data, type }]);
const fetchFile = (url: string) => h.app.inject({ method: "GET", url: url.replace("http://api.test", "") });
const filesOf = (tenantId: string) => {
  try {
    return readdirSync(join(dir, "tenants", tenantId));
  } catch {
    return [];
  }
};
const logoUrlOf = async (tenantId: string) => (await h.owner.query("SELECT logo_url FROM tenants WHERE id = $1", [tenantId])).rows[0].logo_url as string | null;

describe("salon logo", () => {
  it("uploads, serves the same bytes as an image, replaces (removing the old file) and removes", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const first = await logo(o.token, pad(PNG, 500));
    expect(first.status).toBe(200);
    expect(first.body.logoUrl).toMatch(new RegExp(`^http://api\\.test/api/v1/files/tenants/${t}/logo-[a-z0-9]+-[0-9a-f]{12}\\.png$`));
    expect(await logoUrlOf(t)).toBe(first.body.logoUrl);
    const served = await fetchFile(first.body.logoUrl);
    expect(served.statusCode).toBe(200);
    expect(served.headers["content-type"]).toBe("image/png");
    expect(served.headers["x-content-type-options"]).toBe("nosniff");
    expect(served.rawPayload.equals(pad(PNG, 500))).toBe(true);

    const second = await logo(o.token, pad(JPG, 300), "image/jpeg");
    expect(second.body.logoUrl).toMatch(/\.jpg$/);
    expect(filesOf(t)).toEqual([second.body.logoUrl.split("/").pop()]);
    expect((await fetchFile(first.body.logoUrl)).statusCode).toBe(404);

    expect((await call(h, "DELETE", "/business/logo", { token: o.token })).status).toBe(204);
    expect(await logoUrlOf(t)).toBeNull();
    expect(filesOf(t)).toEqual([]);
    expect((await call(h, "DELETE", "/business/logo", { token: o.token })).status).toBe(204);

    const audit = await h.owner.query("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'business.logo.%' ORDER BY created_at", [t]);
    expect(audit.rows.map((r) => r.action)).toEqual(["business.logo.set", "business.logo.set", "business.logo.remove"]);
  });

  it("goes by the file's bytes, not its claimed type: WebP ok, a PNG labelled GIF ok, HTML labelled PNG and SVG refused", async () => {
    const o = await register(h);
    expect((await logo(o.token, pad(WEBP, 100), "image/webp")).body.logoUrl).toMatch(/\.webp$/);
    expect((await logo(o.token, pad(PNG, 100), "image/gif")).body.logoUrl).toMatch(/\.png$/);
    const html = await logo(o.token, Buffer.from("<html><script>alert(1)</script></html>"), "image/png");
    expect(html.status).toBe(400);
    expect(html.body.error.fields.logo).toEqual(["Use a PNG, JPG or WebP image"]);
    const svg = await logo(o.token, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'), "image/svg+xml");
    expect(svg.status).toBe(400);
  });

  it("2 MB exactly is fine, one byte more is refused; empty, wrong field, extra files and non-uploads are 400", async () => {
    const o = await register(h);
    expect((await logo(o.token, pad(PNG, 2 * 1024 * 1024))).status).toBe(200);
    const big = await logo(o.token, pad(PNG, 2 * 1024 * 1024 + 1));
    expect(big.status).toBe(400);
    expect(big.body.error.fields.logo).toEqual(["The logo can be at most 2 MB"]);
    expect((await logo(o.token, Buffer.alloc(0))).status).toBe(400);
    expect((await upload(o.token, [{ field: "image", data: pad(PNG, 50) }])).status).toBe(400);
    expect((await upload(o.token, [{ field: "logo", data: pad(PNG, 50) }, { field: "logo", data: pad(PNG, 50) }])).status).toBe(400);
    expect((await call(h, "POST", "/business/logo", { token: o.token, body: { logo: "x" } })).status).toBe(400);
    // The 2 MB one is still the logo: failed uploads changed nothing and left no files.
    expect(filesOf(o.body.tenant.id)).toHaveLength(1);
  });

  it("simultaneous uploads: each succeeds, the salon ends with one logo and one file", async () => {
    const o = await register(h);
    const rs = await Promise.all([1, 2, 3, 4].map((i) => logo(o.token, pad(PNG, 100 + i))));
    expect(rs.map((r) => r.status)).toEqual([200, 200, 200, 200]);
    const now = await logoUrlOf(o.body.tenant.id);
    expect(rs.map((r) => r.body.logoUrl)).toContain(now);
    expect(filesOf(o.body.tenant.id)).toEqual([now!.split("/").pop()]);
  });

  it("only owners and managers change it; no token is 401; salons only touch their own file", async () => {
    const a = await register(h);
    const b = await register(h);
    const aLogo = (await logo(a.token, pad(PNG, 100))).body.logoUrl;
    for (const role of ["staff", "receptionist"]) {
      const m = await joinAs(h, a.token, role);
      expect((await logo(m.token, pad(PNG, 100))).status).toBe(403);
      expect((await call(h, "DELETE", "/business/logo", { token: m.token })).status).toBe(403);
    }
    const mgr = await joinAs(h, a.token, "manager");
    expect((await logo(mgr.token, pad(PNG, 100))).status).toBe(200);
    expect((await upload(undefined, [{ field: "logo", data: pad(PNG, 100) }])).status).toBe(401);
    expect((await call(h, "DELETE", "/business/logo")).status).toBe(401);

    // B pointing its logo at A's file (only possible by hand in the database) must not let B delete A's file.
    await h.owner.query("UPDATE tenants SET logo_url = $1 WHERE id = $2", [aLogo, b.body.tenant.id]);
    const aNow = (await logoUrlOf(a.body.tenant.id))!;
    await h.owner.query("UPDATE tenants SET logo_url = $1 WHERE id = $2", [aNow, b.body.tenant.id]);
    expect((await call(h, "DELETE", "/business/logo", { token: b.token })).status).toBe(204);
    expect((await fetchFile(aNow)).statusCode).toBe(200);
    expect(await logoUrlOf(a.body.tenant.id)).toBe(aNow);
  });

  it("the files route serves only stored images and never leaves the upload folder", async () => {
    for (const url of ["/api/v1/files/../../package.json", "/api/v1/files/%2e%2e/%2e%2e/package.json", "/api/v1/files/tenants/x/nope.png", "/api/v1/files/tenants/x/a.html", "/api/v1/files/..%2F..%2Fpackage.json.png"]) {
      expect([400, 404]).toContain((await h.app.inject({ method: "GET", url })).statusCode);
    }
  });
});

describe("business details", () => {
  it("everyone reads them; owners change any subset; the main branch follows phone, address, time zone and (unrenamed) name", async () => {
    const o = await register(h);
    const t = o.body.tenant.id as string;
    const before = (await call(h, "GET", "/business", { token: o.token })).body;
    expect(before).toMatchObject({ slug: expect.any(String), logoUrl: null, brandColor: null });
    // Where the salon is booked online, from BOOKING_URL (Settings → Online booking shows these).
    const site = before.booking.site as string;
    expect(site).toMatch(/^https?:\/\/[^/]+$/);
    expect(before.booking).toEqual({ site, page: `${site}/b/${before.slug}`, widget: `${site}/widget.js` });
    const recep = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "GET", "/business", { token: recep.token })).body.name).toBe(before.name);

    const r = await call(h, "PATCH", "/business", {
      token: o.token,
      body: { name: "Glow & Co ✨", phone: "+919811112222", city: "Pune", timezone: "Asia/Kolkata", currency: "inr", brandColor: "#FF5A8A", businessType: "spa" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ name: "Glow & Co ✨", phone: "+919811112222", city: "Pune", currency: "INR", brandColor: "#ff5a8a", businessType: "spa", slug: before.slug });
    expect(r.body.booking).toEqual(before.booking);
    const main = (await h.owner.query("SELECT name, phone, city FROM branches WHERE tenant_id = $1 AND is_default", [t])).rows[0];
    expect(main).toEqual({ name: "Glow & Co ✨", phone: "+919811112222", city: "Pune" });
    // A new type in Settings keeps the modules the salon chose.
    const mods = async () => (await h.owner.query("SELECT enabled_modules FROM tenants WHERE id = $1", [t])).rows[0].enabled_modules;
    const modsBefore = await mods();
    await call(h, "PATCH", "/business", { token: o.token, body: { businessType: "barbershop" } });
    expect(await mods()).toEqual(modsBefore);

    // Once the branch has its own name, renaming the salon leaves it alone. Clearing the colour and phone works.
    await h.owner.query("UPDATE branches SET name = 'Koregaon Park' WHERE tenant_id = $1 AND is_default", [t]);
    const r2 = await call(h, "PATCH", "/business", { token: o.token, body: { name: "Glow", brandColor: null, phone: "" } });
    expect(r2.body).toMatchObject({ name: "Glow", brandColor: null, phone: null });
    expect((await h.owner.query("SELECT name FROM branches WHERE tenant_id = $1 AND is_default", [t])).rows[0].name).toBe("Koregaon Park");

    const audit = (await h.owner.query("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'business.update' ORDER BY created_at", [t])).rows;
    expect(audit).toHaveLength(3);
    expect(audit[0].diff.brandColor).toEqual({ from: null, to: "#ff5a8a" });
  });

  it("validates, needs settings.manage, and no token is 401", async () => {
    const o = await register(h);
    const bad = await call(h, "PATCH", "/business", { token: o.token, body: { name: "", brandColor: "pink", timezone: "Mars/Base", currency: "RUPEE", locale: "de", businessType: "zoo", phone: "12" } });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["brandColor", "businessType", "currency", "locale", "name", "phone", "timezone"]);
    expect((await call(h, "PATCH", "/business", { token: o.token, body: {} })).status).toBe(400);
    for (const role of ["staff", "receptionist"]) {
      const m = await joinAs(h, o.token, role);
      expect((await call(h, "PATCH", "/business", { token: m.token, body: { name: "Mine now" } })).status).toBe(403);
    }
    expect((await call(h, "GET", "/business")).status).toBe(401);
    expect((await call(h, "GET", "/business", { token: o.token })).body.name).not.toBe("Mine now");
  });

  it("each salon reads and writes only its own details, also under simultaneous edits", async () => {
    const a = await register(h);
    const b = await register(h);
    await Promise.all([
      call(h, "PATCH", "/business", { token: a.token, body: { name: "Salon A", brandColor: "#111111" } }),
      call(h, "PATCH", "/business", { token: b.token, body: { name: "Salon B", brandColor: "#222222" } }),
      call(h, "PATCH", "/business", { token: a.token, body: { city: "Delhi" } }),
    ]);
    expect((await call(h, "GET", "/business", { token: a.token })).body).toMatchObject({ name: "Salon A", brandColor: "#111111", city: "Delhi" });
    expect((await call(h, "GET", "/business", { token: b.token })).body).toMatchObject({ name: "Salon B", brandColor: "#222222" });
  });
});
