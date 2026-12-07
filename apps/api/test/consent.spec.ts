import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-consent-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A real (blank, greyscale) PNG of the given size. */
function png(w: number, hgt: number): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(hgt, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  const raw = Buffer.alloc((w + 1) * hgt, 255);
  for (let y = 0; y < hgt; y++) raw[y * (w + 1)] = 0; // filter byte per row
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
const dataUrl = (b: Buffer, type = "image/png") => `data:${type};base64,${b.toString("base64")}`;
const SIG = png(300, 100);
const open = (url: string) => h.app.inject({ method: "GET", url: url.replace("http://api.test", "") });
const form = (token: string, body: Record<string, unknown>) => call(h, "POST", "/consent-forms", { token, body });
const client = async (token: string, firstName = "Neha") => (await call(h, "POST", "/clients", { token, body: { firstName } })).body.id as string;
const TEXT = "I agree to a patch test 48 hours before colour.\nI've told staff about allergies & <sensitivities>.\n\nSigned below.";

describe("consent forms", () => {
  it("owner writes a form (stored as escaped HTML); the front desk collects a signature the client's profile shows", async () => {
    const o = await register(h);
    const f = await form(o.token, { name: "Colour consent", body: TEXT });
    expect(f.status).toBe(201);
    expect(f.body).toMatchObject({ name: "Colour consent", body: TEXT, isActive: true, signatures: 0, locked: false });
    expect(f.body.bodyHtml).toBe("<p>I agree to a patch test 48 hours before colour.<br>I&#39;ve told staff about allergies &amp; &lt;sensitivities&gt;.</p><p>Signed below.</p>");

    const desk = await joinAs(h, o.token, "receptionist");
    const c = await client(o.token);
    const s = await call(h, "POST", `/clients/${c}/consents`, { token: desk.token, body: { formId: f.body.id, signature: dataUrl(SIG) } });
    expect(s.status).toBe(201);
    expect(s.body).toMatchObject({ form: { id: f.body.id, name: "Colour consent", bodyHtml: f.body.bodyHtml, removed: false } });

    const listed = (await call(h, "GET", `/clients/${c}/consents`, { token: o.token })).body.data;
    expect(listed.map((x: { id: string }) => x.id)).toEqual([s.body.id]);
    const img = await open(listed[0].signatureUrl);
    expect(img.statusCode).toBe(200);
    expect(img.headers["content-type"]).toBe("image/png");
    expect(img.headers["cache-control"]).toBe("private, max-age=3600");
    expect(img.rawPayload.equals(SIG)).toBe(true);

    // A changed link, or a client-file link pointed at the signature route, opens nothing.
    expect((await open(listed[0].signatureUrl.replace(/s=[^&]+/, "s=AAAA"))).statusCode).toBe(404);
    expect((await open(listed[0].signatureUrl.replace("/consent-signatures/", "/client-files/"))).statusCode).toBe(404);

    const forms = (await call(h, "GET", "/consent-forms", { token: desk.token })).body.data;
    expect(forms).toEqual([expect.objectContaining({ id: f.body.id, signatures: 1, locked: true })]);
    const timeline = (await call(h, "GET", `/clients/${c}/timeline?types=consent`, { token: o.token })).body.data;
    expect(timeline).toEqual([expect.objectContaining({ type: "consent" })]);

    const audit = await h.owner.query(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'consent%' ORDER BY created_at`, [o.body.tenant.id]);
    expect(audit.rows.map((r: { action: string }) => r.action)).toEqual(["consent_form.create", "consent.sign"]);
  });

  it("locks a signed form's text, but not its name or on/off; turned-off and removed forms can't be signed; records stay", async () => {
    const o = await register(h);
    const f = (await form(o.token, { name: "Waxing", body: "Original text." })).body;
    const unsigned = await call(h, "PATCH", `/consent-forms/${f.id}`, { token: o.token, body: { body: "Fixed a typo." } });
    expect(unsigned.body.body).toBe("Fixed a typo.");
    const c = await client(o.token);
    await call(h, "POST", `/clients/${c}/consents`, { token: o.token, body: { formId: f.id, signature: dataUrl(SIG) } });

    const locked = await call(h, "PATCH", `/consent-forms/${f.id}`, { token: o.token, body: { body: "New wording." } });
    expect(locked.status).toBe(409);
    expect(locked.body.error).toMatchObject({ code: "FORM_SIGNED", fields: { body: [expect.any(String)] } });
    expect((await call(h, "PATCH", `/consent-forms/${f.id}`, { token: o.token, body: { body: "  Fixed a typo.\n" } })).status).toBe(200); // same text
    const renamed = await call(h, "PATCH", `/consent-forms/${f.id}`, { token: o.token, body: { name: "Waxing (2025)", isActive: false } });
    expect(renamed.body).toMatchObject({ name: "Waxing (2025)", isActive: false, locked: true });

    const off = await call(h, "POST", `/clients/${c}/consents`, { token: o.token, body: { formId: f.id, signature: dataUrl(SIG) } });
    expect(off.status).toBe(400);
    expect(off.body.error.fields.formId).toEqual(["This form is turned off"]);
    expect((await call(h, "GET", "/consent-forms?active=true", { token: o.token })).body.data).toEqual([]);

    expect((await call(h, "DELETE", `/consent-forms/${f.id}`, { token: o.token })).status).toBe(204);
    expect((await call(h, "GET", "/consent-forms", { token: o.token })).body.data).toEqual([]);
    expect((await call(h, "GET", `/consent-forms/${f.id}`, { token: o.token })).status).toBe(404);
    const kept = (await call(h, "GET", `/clients/${c}/consents`, { token: o.token })).body.data;
    expect(kept).toEqual([expect.objectContaining({ form: expect.objectContaining({ name: "Waxing (2025)", bodyHtml: "<p>Fixed a typo.</p>", removed: true }) })]);
    // The name is free again once the form is removed.
    expect((await form(o.token, { name: "waxing (2025)", body: "x" })).status).toBe(201);
  });

  it("refuses bad input with field errors and stores nothing", async () => {
    const o = await register(h);
    const f = (await form(o.token, { name: "Lash lift", body: "Text." })).body;
    expect((await form(o.token, { name: "LASH LIFT", body: "x" })).body.error).toMatchObject({ code: "NAME_TAKEN", fields: { name: [expect.any(String)] } });
    const empty = await form(o.token, { name: " ", body: "" });
    expect(Object.keys(empty.body.error.fields).sort()).toEqual(["body", "name"]);
    expect((await form(o.token, { name: "Long", body: "x".repeat(20_001) })).body.error.fields.body).toBeDefined();
    expect((await call(h, "PATCH", `/consent-forms/${f.id}`, { token: o.token, body: {} })).status).toBe(400);

    const c = await client(o.token);
    const sign = (body: Record<string, unknown>) => call(h, "POST", `/clients/${c}/consents`, { token: o.token, body });
    const cases: [Record<string, unknown>, string, string][] = [
      [{ formId: f.id }, "signature", "Required"],
      [{ formId: f.id, signature: "hello" }, "signature", "Sign in the box"],
      [{ formId: f.id, signature: dataUrl(SIG, "image/jpeg") }, "signature", "Sign in the box"],
      [{ formId: f.id, signature: dataUrl(Buffer.from("GIF89a not a png at all, padded out to some length")) }, "signature", "Sign in the box"],
      [{ formId: f.id, signature: dataUrl(png(10, 10)) }, "signature", "Sign in the box"],
      [{ formId: f.id, signature: `data:image/png;base64,${"A".repeat(700_001)}` }, "signature", "The signature image is too large"],
      [{ formId: "nope", signature: dataUrl(SIG) }, "formId", "Pick a form"],
    ];
    for (const [body, field, message] of cases) {
      const r = await sign(body);
      expect([r.status, r.body.error.fields[field]]).toEqual([400, [message]]);
    }
    const unknown = await sign({ formId: "00000000-0000-4000-8000-000000000000", signature: dataUrl(SIG) });
    expect(unknown.status).toBe(404);
    expect(unknown.body.error.fields.formId).toBeDefined();
    expect((await call(h, "GET", `/clients/${c}/consents`, { token: o.token })).body.data).toEqual([]);
  });

  it("signatures follow a merge", async () => {
    const o = await register(h);
    const f = (await form(o.token, { name: "Facial", body: "Text." })).body;
    const keep = await client(o.token, "Riya");
    const drop = await client(o.token, "Riya S");
    await call(h, "POST", `/clients/${drop}/consents`, { token: o.token, body: { formId: f.id, signature: dataUrl(SIG) } });
    expect((await call(h, "POST", "/clients/merge", { token: o.token, body: { keepId: keep, mergeIds: [drop] } })).status).toBe(200);
    const moved = (await call(h, "GET", `/clients/${keep}/consents`, { token: o.token })).body.data;
    expect(moved).toHaveLength(1);
    expect((await open(moved[0].signatureUrl)).statusCode).toBe(200);
  });

  it("forms are for settings.manage, signing for clients.edit; staff see only their clients; other salons get 404", async () => {
    const o = await register(h);
    const f = (await form(o.token, { name: "Colour", body: "Text." })).body;
    const c = await client(o.token);
    const s = (await call(h, "POST", `/clients/${c}/consents`, { token: o.token, body: { formId: f.id, signature: dataUrl(SIG) } })).body;

    expect((await call(h, "GET", "/consent-forms")).status).toBe(401);
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await form(desk.token, { name: "Mine", body: "x" })).status).toBe(403);
    expect((await call(h, "PATCH", `/consent-forms/${f.id}`, { token: desk.token, body: { name: "x" } })).status).toBe(403);
    expect((await call(h, "DELETE", `/consent-forms/${f.id}`, { token: desk.token })).status).toBe(403);
    const manager = await joinAs(h, o.token, "manager");
    expect((await form(manager.token, { name: "Manager's", body: "x" })).status).toBe(201);
    const staff = await joinAs(h, o.token, "staff");
    expect((await call(h, "GET", "/consent-forms", { token: staff.token })).status).toBe(403);
    expect((await call(h, "POST", `/clients/${c}/consents`, { token: staff.token, body: { formId: f.id, signature: dataUrl(SIG) } })).status).toBe(403);
    expect((await call(h, "GET", `/clients/${c}/consents`, { token: staff.token })).status).toBe(404); // not their client

    const other = await register(h);
    const theirClient = await client(other.token);
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/consent-forms/${f.id}` },
      { method: "PATCH", url: `/consent-forms/${f.id}`, body: { name: "Taken" } },
      { method: "DELETE", url: `/consent-forms/${f.id}` },
      { method: "GET", url: `/clients/${c}/consents` },
      { method: "POST", url: `/clients/${c}/consents`, body: { formId: f.id, signature: dataUrl(SIG) } },
      { method: "POST", url: `/clients/${theirClient}/consents`, body: { formId: f.id, signature: dataUrl(SIG) } },
    ]);
    expect((await call(h, "GET", "/consent-forms", { token: other.token })).body.data).toEqual([]);
    // The signed link still opens only this salon's image, and a removed client's signatures stop opening.
    expect((await open(s.signatureUrl)).statusCode).toBe(200);
    await call(h, "DELETE", `/clients/${c}`, { token: o.token });
    expect((await open(s.signatureUrl)).statusCode).toBe(404);
  });
});
