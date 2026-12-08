// Phase 17 (Dev B): the owner's full data export and salon deletion (src/modules/tenants/tenant-data.*).
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import JSZip from "jszip";
import { encrypt } from "../src/common/crypto";
import { BillingService } from "../src/modules/billing/billing.service";
import { TenantDataService } from "../src/modules/tenants/tenant-data.service";
import { EXPORT_KEEP_DAYS, purgeJobOptions, runPurgeJob } from "../src/ops/tenant-jobs";
import { call, type Harness, joinAs, lastMail, login, openHarness, ORIGIN, PASSWORD, register, TEST_TOTP_SECRET, testTotp } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-tenant-data-"));
let h: Harness;
let data: TenantDataService;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
  data = h.app.get(TenantDataService);
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]), Buffer.alloc(500, 1)]);
async function uploadFile(token: string, clientId: string) {
  const boundary = "----salontest" + Math.random().toString(16).slice(2);
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="x.png"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    PNG,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const r = await h.app.inject({ method: "POST", url: `/api/v1/clients/${clientId}/files?kind=photo_before`, headers: { "content-type": `multipart/form-data; boundary=${boundary}`, origin: ORIGIN, authorization: `Bearer ${token}` }, payload });
  if (r.statusCode !== 201) throw new Error(`upload failed: ${r.statusCode} ${r.body}`);
  return r.json() as { id: string };
}

// Review item 6: starting an export needs the owner's password (or emailed code), as deleting does.
async function exported(token: string, proof: Record<string, unknown> = { password: PASSWORD }) {
  const s = await call(h, "POST", "/tenant/export", { token, body: proof });
  expect(s.status).toBe(202);
  for (let i = 0; i < 300; i++) {
    const r = await call(h, "GET", `/tenant/exports/${s.body.id}`, { token });
    if (r.body.status === "completed" || r.body.status === "failed") {
      const d = await h.app.inject({ method: "GET", url: `/api/v1/tenant/exports/${s.body.id}/download`, headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });
      return { id: s.body.id as string, job: r.body, status: d.statusCode, headers: d.headers, zip: d.statusCode === 200 ? await JSZip.loadAsync(d.rawPayload) : null };
    }
    await new Promise((res) => setTimeout(res, 100));
  }
  throw new Error("export did not finish in 30 s");
}
const auditRows = async (tenantId: string | null, action: string, entityId?: string) =>
  (await h.owner.query("SELECT tenant_id, user_id, action, entity_id, diff FROM audit_logs WHERE action = $1 AND (tenant_id = $2 OR ($2::uuid IS NULL AND tenant_id IS NULL)) AND ($3::text IS NULL OR entity_id = $3)", [action, tenantId, entityId ?? null])).rows;

describe("full data export (owner)", () => {
  it("zips every table of the salon as JSON and CSV with its files, nothing secret and nothing of another salon", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    const other = await register(h);
    await call(h, "POST", "/clients", { token: other.token, body: { firstName: "Zelda-Other-Salon" } });
    const c = (await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Asha", lastName: "Rao", phone: "+14165550101", email: "asha@x.test" } })).body.id as string;
    await call(h, "POST", "/clients", { token: o.token, body: { firstName: "=cmd()", notes: "formula" } });
    await uploadFile(o.token, c);

    const x = await exported(o.token);
    expect(x.job).toMatchObject({ status: "completed", ready: true });
    expect(x.job.totals.rows).toBeGreaterThan(2);
    expect(x.job.totals.files).toBe(1);
    expect(x.status).toBe(200);
    expect(x.headers["content-type"]).toBe("application/zip");
    expect(x.headers["content-disposition"]).toMatch(/^attachment; filename="salon-data-\d{4}-\d{2}-\d{2}\.zip"$/);
    expect(x.headers["cache-control"]).toBe("private, no-store");
    const zip = x.zip!;
    const names = Object.keys(zip.files);
    expect(names).toEqual(expect.arrayContaining(["README.txt", "manifest.json", "salon.json", "team.json", "tables/clients.json", "tables/clients.csv"]));
    expect(names.some((n) => n.startsWith(`files/tenants/${tid}/clients/${c}/`) && n.endsWith(".png"))).toBe(true);

    const salon = JSON.parse(await zip.file("salon.json")!.async("string"));
    expect(salon.id).toBe(tid);
    const team = JSON.parse(await zip.file("team.json")!.async("string"));
    expect(team).toEqual([expect.objectContaining({ role: "owner", email: o.email })]);
    const clients = JSON.parse(await zip.file("tables/clients.json")!.async("string"));
    expect(clients.map((r: { first_name: string }) => r.first_name).sort()).toEqual(["=cmd()", "Asha"]);
    expect(clients.every((r: { tenant_id: string }) => r.tenant_id === tid)).toBe(true);
    const csv = await zip.file("tables/clients.csv")!.async("string");
    expect(csv).toContain("'=cmd()"); // formula-safe, as the client export
    const manifest = JSON.parse(await zip.file("manifest.json")!.async("string"));
    expect(manifest).toMatchObject({ tenantId: tid, tables: expect.objectContaining({ clients: 2 }), files: 1 });

    // Nothing of the other salon, and no secrets anywhere (hashes, encrypted keys, tokens, passwords).
    const all = (await Promise.all(names.filter((n) => n.endsWith(".json")).map((n) => zip.file(n)!.async("string")))).join("\n");
    expect(all).not.toContain("Zelda-Other-Salon");
    expect(all).not.toContain(other.body.tenant.id);
    for (const json of names.filter((n) => n.startsWith("tables/") && n.endsWith(".json"))) {
      const rows = JSON.parse(await zip.file(json)!.async("string")) as Record<string, unknown>[];
      for (const k of Object.keys(rows[0] ?? {})) expect(k).not.toMatch(/(_enc$|_hash$|secret|token|password)/i);
    }
    expect(await auditRows(tid, "tenant.export.start", x.id)).toHaveLength(1);
    expect(await auditRows(tid, "tenant.export.download", x.id)).toHaveLength(1);
  }, 60_000);

  it("is the owner's alone: a manager is refused, and another salon's export can't be read", async () => {
    const o = await register(h);
    const m = await joinAs(h, o.token, "manager");
    expect((await call(h, "POST", "/tenant/export", { token: m.token })).status).toBe(403);
    expect((await call(h, "GET", "/tenant/exports", { token: m.token })).status).toBe(403);
    const x = await exported(o.token);
    const other = await register(h);
    expect((await call(h, "GET", `/tenant/exports/${x.id}`, { token: other.token })).status).toBe(404);
    const d = await h.app.inject({ method: "GET", url: `/api/v1/tenant/exports/${x.id}/download`, headers: { authorization: `Bearer ${other.token}`, origin: ORIGIN } });
    expect(d.statusCode).toBe(404);
    expect((await call(h, "GET", "/tenant/exports", { token: o.token })).body.data).toHaveLength(1);
  }, 60_000);
});

describe("salon deletion (soft delete, restore, purge)", () => {
  it("needs the salon's name and the owner's password; a manager can't", async () => {
    const o = await register(h);
    const slug = o.body.tenant.slug as string;
    const m = await joinAs(h, o.token, "manager");
    expect((await call(h, "DELETE", "/tenant", { token: m.token, body: { confirm: slug, password: PASSWORD } })).status).toBe(403);
    const wrongName = await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: "not-it", password: PASSWORD } });
    expect(wrongName.status).toBe(400);
    expect(wrongName.body.error.fields.confirm[0]).toContain(slug);
    const wrongPw = await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: "nope" } });
    expect(wrongPw.status).toBe(400);
    expect(wrongPw.body.error.fields.password).toEqual(["Wrong password"]);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug } })).status).toBe(400);
    expect((await call(h, "GET", "/clients", { token: o.token })).status).toBe(200); // nothing happened
  });

  it("refuses while a paid subscription is still running", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    await h.owner.query("INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, status) VALUES ($1, 'stripe', $2, 'active')", [tid, `sub_test_${tid.slice(0, 8)}`]);
    const r = await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: o.body.tenant.slug, password: PASSWORD } });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("SUBSCRIPTION_ACTIVE");
    await h.owner.query("UPDATE subscriptions SET cancel_at_period_end = true WHERE tenant_id = $1", [tid]);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: o.body.tenant.slug, password: PASSWORD } })).status).toBe(200);
  });

  it("hides the salon at once, lets the owner restore it, and erases it with its files after the grace period", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    const slug = o.body.tenant.slug as string;
    const m = await joinAs(h, o.token, "manager");
    const c = (await call(h, "POST", "/clients", { token: o.token, body: { firstName: "Gone", lastName: "Soon" } })).body.id as string;
    await uploadFile(o.token, c);
    const x = await exported(o.token);
    const fileDir = join(dir, "private", "tenants", tid);
    expect(existsSync(fileDir)).toBe(true);

    const del = await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug.toUpperCase(), password: PASSWORD } });
    expect(del.status).toBe(200);
    const purgeAfter = new Date(del.body.purgeAfter);
    expect(Math.round((purgeAfter.getTime() - new Date(del.body.deletedAt).getTime()) / 86_400_000)).toBe(30);
    expect((await auditRows(tid, "tenant.delete", tid))[0]).toMatchObject({ diff: { slug, purgeAfter: del.body.purgeAfter } });
    // Gone for everyone at once: the team, the booking page.
    expect((await call(h, "GET", "/clients", { token: o.token })).body.error.code).toBe("NO_ACCESS");
    expect((await call(h, "GET", "/clients", { token: m.token })).status).toBe(403);
    expect((await call(h, "GET", `/public/${slug}`)).status).toBe(404);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD } })).status).toBe(403);

    // Only the owner restores, during the grace period.
    expect((await call(h, "POST", `/me/tenants/${tid}/restore`, { token: m.token })).status).toBe(403);
    const back = await call(h, "POST", `/me/tenants/${tid}/restore`, { token: o.token });
    expect(back.status).toBe(200);
    expect((await call(h, "GET", "/clients", { token: o.token })).status).toBe(200);
    expect((await call(h, "POST", `/me/tenants/${tid}/restore`, { token: o.token })).status).toBe(409);
    expect(await auditRows(tid, "tenant.restore", tid)).toHaveLength(1);
    // A restored salon is never purged.
    expect(await data.purge(tid, new Date(Date.now() + 40 * 86_400_000))).toEqual({ purged: false, files: 0 });

    // Deleted again: not purged before its day, purged after it.
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD } })).status).toBe(200);
    expect(await data.purge(tid, new Date(Date.now() + 29 * 86_400_000))).toEqual({ purged: false, files: 0 });
    const done = await data.purge(tid, new Date(Date.now() + 31 * 86_400_000));
    expect(done.purged).toBe(true);
    expect(done.files).toBe(2); // the client's photo and the export archive
    expect((await h.owner.query("SELECT 1 FROM tenants WHERE id = $1", [tid])).rowCount).toBe(0);
    expect((await h.owner.query("SELECT 1 FROM clients WHERE tenant_id = $1", [tid])).rowCount).toBe(0);
    expect((await h.owner.query("SELECT 1 FROM memberships WHERE tenant_id = $1", [tid])).rowCount).toBe(0);
    expect((await h.owner.query("SELECT 1 FROM audit_logs WHERE tenant_id = $1", [tid])).rowCount).toBe(0);
    expect(existsSync(join(dir, `private/tenants/${tid}/data-exports/${x.id}.zip`))).toBe(false);
    // The record of the purge outlives the salon, under the owner who deleted it.
    const purged = await auditRows(null, "tenant.purged", tid);
    expect(purged).toHaveLength(1);
    expect(purged[0]).toMatchObject({ tenant_id: null, diff: { slug, files: 2 } });
    // Review item 17 (changed expectation, was "the people keep their accounts"): the people who belonged only to this
    // salon (the owner and the manager here) are deleted with it; someone with another salon keeps their account (below).
    expect((await h.owner.query("SELECT 1 FROM users WHERE email = ANY($1)", [[o.email, m.email]])).rowCount).toBe(0);
    expect((await login(h, o.email)).status).toBe(401);
  }, 90_000);
});

const DAY = 86_400_000;
const totpOn = (userId: string) => h.owner.query("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [userId, encrypt(h.env.ENCRYPTION_KEY, TEST_TOTP_SECRET)]);
const userIdOf = async (email: string) => (await h.owner.query("SELECT id FROM users WHERE email = $1", [email])).rows[0].id as string;

describe("review item 6: proving it is the owner again", () => {
  it("export: needs the password; with 2FA on also the authenticator code", async () => {
    const o = await register(h);
    // Three tries here: POST /tenant/export is limited to 3 a day per salon (rate-limit.guard.ts), refused ones included.
    const wrong = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: "nope" } });
    expect(wrong.body.error.fields.password).toEqual(["Wrong password"]);
    const uid = await userIdOf(o.email);
    await totpOn(uid);
    const no2fa = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: PASSWORD } });
    expect(no2fa.status).toBe(400);
    expect(no2fa.body.error.code).toBe("MFA_REQUIRED");
    const x = await exported(o.token, { password: PASSWORD, code: await testTotp(h, uid) });
    expect(x.job.status).toBe("completed");
    const list = await call(h, "GET", "/tenant/exports", { token: o.token });
    expect(list.body).toMatchObject({ purgeDays: 30, proof: { password: true, emailCode: false, totp: true } });
  }, 60_000);

  it("delete with 2FA on: slug and password alone are refused; with the code it deletes", async () => {
    const o = await register(h);
    const uid = await userIdOf(o.email);
    await totpOn(uid);
    const slug = o.body.tenant.slug as string;
    const r = await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD } });
    expect(r.status).toBe(400);
    expect(r.body.error.code).toBe("MFA_REQUIRED");
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD, code: "000000" } })).body.error.code).toBe("MFA_REQUIRED");
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD, code: await testTotp(h, uid) } })).status).toBe(200);
  });

  it("an owner without a password confirms with an emailed 6-digit code: 10 minutes, 5 tries, used once", async () => {
    const o = await register(h);
    const uid = await userIdOf(o.email);
    await h.owner.query("UPDATE users SET password_hash = NULL WHERE id = $1", [uid]);
    const slug = o.body.tenant.slug as string;
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug } })).body.error.fields.emailCode).toEqual(["Enter the code we emailed you"]);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, emailCode: "123456" } })).body.error.fields.emailCode).toEqual(["The code has expired; ask for a new one"]);
    const sent = await call(h, "POST", "/tenant/reauth-code", { token: o.token });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ sent: true, expiresInS: 600 });
    expect((await call(h, "POST", "/tenant/reauth-code", { token: o.token })).status).toBe(429); // one a minute
    const mail = await lastMail(h, o.email, "tenant_reauth_code");
    const code = /(\d{6})/.exec(mail!.subject)![1]!;
    expect(await h.redis.ttl(`reauth:code:${uid}`)).toBeGreaterThan(590);
    const bad = code === "000000" ? "111111" : "000000";
    for (let i = 0; i < 4; i++) expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, emailCode: bad } })).body.error.fields.emailCode).toEqual(["Wrong code"]);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, emailCode: bad } })).body.error.fields.emailCode).toEqual(["Too many wrong codes; ask for a new one"]);
    // The right code no longer works after 5 wrong ones: a new one is needed.
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, emailCode: code } })).status).toBe(400);
    await h.redis.del(`reauth:sent:${uid}`);
    await call(h, "POST", "/tenant/reauth-code", { token: o.token });
    const code2 = /(\d{6})/.exec((await lastMail(h, o.email, "tenant_reauth_code"))!.subject)![1]!;
    expect((await call(h, "POST", "/tenant/export", { token: o.token, body: { emailCode: code2 } })).status).toBe(202);
    // Used once.
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, emailCode: code2 } })).status).toBe(400);
  }, 60_000);
});

describe("review items 4, 5, 7, 17: the export and purge jobs", () => {
  it("an export stuck for over 2 hours is marked failed when a new one is asked for", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    const [stuck] = (await h.owner.query("INSERT INTO export_jobs (tenant_id, type, status, params, created_at, updated_at) VALUES ($1, 'tenant.zip', 'running', '{}', now() - interval '3 hours', now() - interval '3 hours') RETURNING id", [tid])).rows;
    const x = await exported(o.token);
    expect(x.id).not.toBe(stuck.id);
    expect(x.job.status).toBe("completed");
    expect((await h.owner.query("SELECT status, totals FROM export_jobs WHERE id = $1", [stuck.id])).rows[0]).toMatchObject({ status: "failed", totals: { error: "The export stopped; start a new one" } });
  }, 60_000);

  it("restore: 410 once the window is over; the owner's deleted salons are listed with their last day", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    const slug = o.body.tenant.slug as string;
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD } })).status).toBe(200);
    const listed = await call(h, "GET", "/me/deleted-tenants", { token: o.token });
    expect(listed.body.purgeDays).toBe(30);
    expect(listed.body.data).toEqual([expect.objectContaining({ id: tid, slug, name: o.body.tenant.name })]);
    await h.owner.query("UPDATE tenants SET deleted_at = now() - interval '31 days' WHERE id = $1", [tid]);
    expect((await call(h, "GET", "/me/deleted-tenants", { token: o.token })).body.data).toEqual([]);
    const late = await call(h, "POST", `/me/tenants/${tid}/restore`, { token: o.token });
    expect(late.status).toBe(410);
    expect(late.body.error.code).toBe("RESTORE_WINDOW_OVER");
    await data.purge(tid);
  });

  it("purge jobs: 5 attempts with backoff; one that runs early moves itself to the due time", async () => {
    expect(purgeJobOptions("t", 1000)).toMatchObject({ jobId: "purge-t", delay: 1000, attempts: 5, backoff: { type: "exponential", delay: 60_000 } });
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: o.body.tenant.slug, password: PASSWORD } })).status).toBe(200);
    const job = await (data as unknown as { purgeQ: { queue: { getJob(id: string): Promise<{ opts: Record<string, unknown> }> } } }).purgeQ.queue.getJob(`purge-${tid}`);
    expect(job.opts).toMatchObject({ attempts: 5, backoff: { type: "exponential", delay: 60_000 } });
    const moved: number[] = [];
    const early = { data: { tenantId: tid }, moveToDelayed: async (ts: number) => void moved.push(ts) };
    await expect(runPurgeJob(data.jobs, early as never, "tok")).rejects.toThrow(); // DelayedError
    const deletedAt = (await h.owner.query("SELECT deleted_at FROM tenants WHERE id = $1", [tid])).rows[0].deleted_at as Date;
    expect(moved).toEqual([deletedAt.getTime() + 30 * DAY]);
    await expect(runPurgeJob(data.jobs, early as never, "tok", new Date(Date.now() + 31 * DAY))).resolves.toMatchObject({ purged: true });
  });

  it("purge: ends the subscription at the provider, keeps the platform invoices with who they were for, deletes only people with no other salon, and is audited", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    const slug = o.body.tenant.slug as string;
    const ownerId = await userIdOf(o.email);
    const m = await joinAs(h, o.token, "manager");
    // The manager also works at another salon: kept.
    const other = await register(h);
    await h.owner.query("INSERT INTO memberships (tenant_id, user_id, role, status) SELECT $1, id, 'staff', 'active' FROM users WHERE email = $2", [other.body.tenant.id, m.email]);
    await h.owner.query("INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, status, cancel_at_period_end) VALUES ($1, 'stripe', $2, 'active', true)", [tid, `sub_purge_${tid.slice(0, 8)}`]);
    const [invoice] = (await h.owner.query("INSERT INTO platform_invoices (tenant_id, amount, issued_at) VALUES ($1, 49, now()) RETURNING id", [tid])).rows;
    const billing = h.app.get(BillingService);
    const cancel = jest.spyOn(billing, "cancelForPurge").mockResolvedValue(undefined);
    try {
      expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: slug, password: PASSWORD } })).status).toBe(200);
      expect((await data.purge(tid, new Date(Date.now() + 31 * DAY))).purged).toBe(true);
      expect(cancel).toHaveBeenCalledWith("stripe", `sub_purge_${tid.slice(0, 8)}`);
    } finally {
      cancel.mockRestore();
    }
    expect((await h.owner.query("SELECT tenant_id, tenant_name, tenant_ref FROM platform_invoices WHERE id = $1", [invoice.id])).rows[0]).toEqual({ tenant_id: null, tenant_name: o.body.tenant.name, tenant_ref: tid });
    expect((await h.owner.query("SELECT email FROM users WHERE email = ANY($1)", [[o.email, m.email]])).rows.map((r) => r.email)).toEqual([m.email]);
    expect(await auditRows(null, "tenant.purged", tid)).toEqual([expect.objectContaining({ user_id: ownerId, diff: expect.objectContaining({ slug, subscriptionsCancelled: 1 }) })]);
  }, 60_000);

  it("a failing subscription cancel stops the purge (it retries); nothing is deleted", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    await h.owner.query("INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, status, cancel_at_period_end) VALUES ($1, 'stripe', $2, 'active', true)", [tid, `sub_fail_${tid.slice(0, 8)}`]);
    expect((await call(h, "DELETE", "/tenant", { token: o.token, body: { confirm: o.body.tenant.slug, password: PASSWORD } })).status).toBe(200);
    const cancel = jest.spyOn(h.app.get(BillingService), "cancelForPurge").mockRejectedValue(new Error("stripe down"));
    try {
      await expect(data.purge(tid, new Date(Date.now() + 31 * DAY))).rejects.toThrow(/stripe down/);
    } finally {
      cancel.mockRestore();
    }
    expect((await h.owner.query("SELECT 1 FROM tenants WHERE id = $1", [tid])).rowCount).toBe(1);
    await h.owner.query("UPDATE subscriptions SET status = 'cancelled' WHERE tenant_id = $1", [tid]);
    expect((await data.purge(tid, new Date(Date.now() + 31 * DAY))).purged).toBe(true);
  });

  it("a salon deleted outside the app is purged and audited with no one as the actor", async () => {
    const o = await register(h);
    const tid = o.body.tenant.id as string;
    await h.owner.query("UPDATE tenants SET deleted_at = now() - interval '31 days' WHERE id = $1", [tid]);
    expect((await data.purge(tid)).purged).toBe(true);
    expect(await auditRows(null, "tenant.purged", tid)).toEqual([expect.objectContaining({ tenant_id: null, user_id: null })]);
  });

  it("the daily sweep purges salons whose job was lost, counts the overdue ones, and expires old exports", async () => {
    const lost = await register(h);
    const lostId = lost.body.tenant.id as string;
    await h.owner.query("UPDATE tenants SET deleted_at = now() - interval '33 days' WHERE id = $1", [lostId]);
    expect(await data.jobs.overdueCount()).toBeGreaterThanOrEqual(1);
    const o = await register(h);
    const x = await exported(o.token);
    const key = (await h.owner.query("SELECT file_url FROM export_jobs WHERE id = $1", [x.id])).rows[0].file_url as string;
    const r = await data.jobs.sweep(new Date(Date.now() + (EXPORT_KEEP_DAYS + 1) * DAY));
    expect(r.purged).toBeGreaterThanOrEqual(1);
    expect((await h.owner.query("SELECT 1 FROM tenants WHERE id = $1", [lostId])).rowCount).toBe(0);
    expect(r.exportsExpired).toBeGreaterThanOrEqual(1);
    expect(existsSync(join(dir, key))).toBe(false);
    const after = await call(h, "GET", `/tenant/exports/${x.id}`, { token: o.token });
    expect(after.body).toMatchObject({ ready: false, expired: true });
  }, 60_000);
});
