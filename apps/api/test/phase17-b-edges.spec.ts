// QA edge cases for Phase 17 (Dev B, operations): the owner's full data export, salon deletion (soft delete, restore,
// purge), the nightly backup and restore test, the API's metrics, the Caddy rule that hides them, and the after-deploy
// smoke test. Checked against p17-devB-decisions.md (D7-D16, D24-D26) and GO_LIVE.md §5. Where the decisions leave
// behaviour open the test name says "probe" and records what happens instead of failing.
import { spawn } from "node:child_process";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join, resolve } from "node:path";
import JSZip from "jszip";
import pg from "pg";
import { encrypt as encryptSecret } from "../src/common/crypto";
import { KnowledgeService } from "../src/modules/knowledge/knowledge.service";
import { KnowledgeSyncQueue } from "../src/modules/knowledge/knowledge-sync";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { STORAGE, type StorageProvider } from "../src/modules/storage/storage.provider";
import { TenantDataService } from "../src/modules/tenants/tenant-data.service";
import { backupEnvSchema, backupOptions, runBackupCommand } from "../src/ops/backup-cli";
import { backupKey, databaseOf, decrypt, dumpDatabase, encrypt, fetchBackup, type Manifest, manifestKey, pruneBackups, restoreCheck, scratchName, type BackupOptions, type BackupStore } from "../src/ops/backup";
import { at, nextWeekday, salonIn } from "./booking-fixtures";
import { fillTenant, tenantIds, tenantTables, fingerprint } from "./isolation-support";
import { call, DEMO, type Harness, joinAs, lastMail, login, openHarness, ORIGIN, PASSWORD, register, setDemoPasswords, TEST_TOTP_SECRET, testTotp } from "./support";

/* eslint-disable @typescript-eslint/no-explicit-any -- raw rows and zip contents are checked field by field */

const REPO = resolve(__dirname, "../../..");
const QA_DIR = "/private/tmp/claude-502/s/814091284379/qa17b";
mkdirSync(QA_DIR, { recursive: true });
const dir = mkdtempSync(join(QA_DIR, "api-storage-"));
const OWNER = process.env.TEST_OWNER_URL!;
const DB = databaseOf(OWNER);
const DAY_MS = 86_400_000;
/**
 * The backup tests dump DB and restore into its scratch copy (scratchName(DB), DB_rc_<hash>), which they drop. Nothing here
 * drops or restores into DB itself, but they must still only ever run against a test database: the shared one made by
 * test/global-setup.cjs (salon_crm_apitest) or a private QA copy (salon_crm_qa..., ..._test). Never the real database
 * (salon_crm), the preview (salon_crm_preview) or anything else.
 */
const isTestDatabase = (db: string) => !["salon_crm", "salon_crm_preview"].includes(db) && /^salon_crm_(\w*test\w*|qa\w*)$/.test(db) && !/_rc_[0-9a-f]{8}$/.test(db);

let h: Harness;
let data: TenantDataService;
let storage: StorageProvider;
let admin: pg.Client;
beforeAll(async () => {
  expect({ DB, test: isTestDatabase(DB) }).toEqual({ DB, test: true }); // never a real database
  h = await openHarness({ STORAGE_LOCAL_DIR: dir, DATABASE_PLATFORM_URL: process.env.TEST_PLATFORM_URL! });
  data = h.app.get(TenantDataService);
  storage = h.app.get<StorageProvider>(STORAGE);
  const u = new URL(OWNER);
  u.pathname = "/postgres";
  admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
}, 60_000);
afterAll(async () => {
  await h?.close();
  if (admin && isTestDatabase(DB)) await admin.query(`DROP DATABASE IF EXISTS "${scratchName(DB)}" WITH (FORCE)`).catch(() => undefined);
  await admin?.end();
  rmSync(dir, { recursive: true, force: true });
});

const q = async (sql: string, params: unknown[] = []): Promise<any[]> => (await h.owner.query(sql, params)).rows;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function salon(over: Record<string, unknown> = {}) {
  const o = await register(h, over);
  if (o.status !== 201 && o.status !== 200) throw new Error(`register: ${o.status} ${JSON.stringify(o.body)}`);
  const [m] = await q("SELECT m.tenant_id, m.user_id, t.slug::text AS slug FROM memberships m JOIN users u ON u.id = m.user_id JOIN tenants t ON t.id = m.tenant_id WHERE u.email = $1", [o.email]);
  return { token: o.token, email: o.email, tenantId: m.tenant_id as string, userId: m.user_id as string, slug: m.slug as string };
}

/** The owner's proof (Dev B's fix for finding 1): the password, plus the TOTP code when 2FA is on. */
type Proof = { password?: string; code?: string; emailCode?: string };
async function startExport(token: string, proof: Proof = { password: PASSWORD }) {
  const s = await call(h, "POST", "/tenant/export", { token, body: proof });
  expect({ status: s.status, body: s.status === 202 ? null : s.body }).toEqual({ status: 202, body: null });
  return s.body.id as string;
}
async function waitExport(token: string, id: string, limitMs = 60_000) {
  const t0 = Date.now();
  while (Date.now() - t0 < limitMs) {
    const r = await call(h, "GET", `/tenant/exports/${id}`, { token });
    if (r.body.status === "completed" || r.body.status === "failed") return r.body;
    await sleep(100);
  }
  throw new Error(`export ${id} did not finish in ${limitMs} ms`);
}
async function download(token: string, id: string) {
  const d = await h.app.inject({ method: "GET", url: `/api/v1/tenant/exports/${id}/download`, headers: { authorization: `Bearer ${token}`, origin: ORIGIN } });
  return { status: d.statusCode, zip: d.statusCode === 200 ? await JSZip.loadAsync(d.rawPayload) : null, bytes: d.rawPayload.length };
}
async function exportZip(token: string, proof?: Proof) {
  const id = await startExport(token, proof);
  const job = await waitExport(token, id);
  expect(job.status).toBe("completed");
  const d = await download(token, id);
  expect(d.status).toBe(200);
  return { id, job, zip: d.zip! };
}
async function texts(zip: JSZip): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const n of Object.keys(zip.files)) if (!zip.files[n]!.dir && !n.startsWith("files/")) out[n] = await zip.file(n)!.async("string");
  return out;
}
/** RFC 4180 reader (quotes, doubled quotes, CR LF inside quotes), after the BOM. */
function parseCsv(s: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let i = s.charCodeAt(0) === 0xfeff ? 1 : 0;
  let quoted = false;
  for (; i < s.length; i++) {
    const c = s[i]!;
    if (quoted) {
      if (c === '"' && s[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\r" && s[i + 1] === "\n") {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
      i++;
    } else cell += c;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}
function walk(d: string): string[] {
  if (!existsSync(d)) return [];
  return readdirSync(d).flatMap((n) => {
    const p = join(d, n);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}
const put = (key: string, body: Buffer | string) => storage.upload({ key, body: Buffer.from(body), contentType: "application/octet-stream", contentLength: Buffer.from(body).length });
async function aClient(tenantId: string, first = "Asha") {
  const [c] = await q("INSERT INTO clients (tenant_id, first_name, last_name) VALUES ($1, $2, 'Rao') RETURNING id", [tenantId, first]);
  return c.id as string;
}
/** Waits until no knowledge sync of the salon is queued or running (its knowledge base is rebuilt in the background
 * after set-up, and since Phase 18D also from notes and documents, so a quiet half second alone is not proof). */
async function noSync(tenantId: string) {
  const queue = h.app.get(KnowledgeSyncQueue);
  const kb = h.app.get(KnowledgeService);
  for (let i = 0; i < 200; i++) {
    if ((await queue.waiting(tenantId)) === 0 && !(await kb.isRunning(tenantId))) return;
    await sleep(250);
  }
}
/** Waits until a salon's rows stop changing (its knowledge base is rebuilt in the background after set-up). */
async function settle(tenantId: string) {
  await noSync(tenantId);
  const tables = await tenantTables(h.owner);
  let prev = JSON.stringify(await fingerprint(h.owner, tenantId, tables));
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const cur = JSON.stringify(await fingerprint(h.owner, tenantId, tables));
    if (cur === prev) return;
    prev = cur;
  }
}
async function adminToken() {
  await setDemoPasswords(h);
  const hash = (await q("SELECT password_hash FROM users WHERE email = $1", [Object.values(DEMO.users)[0]]))[0].password_hash as string;
  await q("UPDATE users SET password_hash = $2 WHERE email = $1", [DEMO.platformAdmin, hash]);
  const r = await login(h, DEMO.platformAdmin);
  expect(r.status).toBe(200);
  const id = (await q("SELECT id FROM users WHERE email = $1", [DEMO.platformAdmin]))[0].id as string;
  await h.redis.del(`bf:admin:${id}`, `bf:admin-impersonate:${id}`);
  return r.token;
}
/** Secret-looking column names the export must never contain (wider than the service's own SECRET_COLUMN). */
const SECRETISH = /(_enc$|_hash$|secret|token|password|pepper|totp|api_?key|private_?key|^keys$|^embedding$|^salt$)/i;

/* ====================================================================================================== export */

describe("salon export", () => {
  it("contains only that salon's rows: a look-alike second salon, filled in every tenant table, leaks nothing", async () => {
    const A = await salon({ businessName: "Look Alike Studio" });
    const B = await salon({ businessName: "Look Alike Studio" });
    for (const s of [A, B]) {
      await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Asha", lastName: "Rao", phone: "+14165550123", email: "asha.rao@lookalike.test" } });
    }
    const fa = await fillTenant(h.owner, A.tenantId, "QA17EXA");
    const fb = await fillTenant(h.owner, B.tenantId, "QA17EXB");
    const tables = await tenantTables(h.owner);
    // Every tenant table should be filled for both; tables the filler could not fill are reported, not failed.
    console.log(`[qa17b] export isolation: ${fa.filled.length}/${tables.length} tables filled for A; unfilled A: ${JSON.stringify(fa.missing)}; unfilled B: ${Object.keys(fb.missing).join(", ")}`);
    const bIds = (await tenantIds(h.owner, B.tenantId, tables)).all;
    await settle(A.tenantId);

    const x = await exportZip(A.token);
    const t = await texts(x.zip);
    const all = Object.values(t).join("\n");
    expect(all).not.toContain("QA17EXB");
    for (const id of bIds) expect(all.includes(id) ? id : null).toBeNull();
    expect(all).toContain("QA17EXA");

    // Every table of A appears with its exact row count, as JSON and CSV, and every JSON row is A's.
    const manifest = JSON.parse(t["manifest.json"]!);
    for (const table of tables) {
      let n = Number((await q(`SELECT count(*)::int AS n FROM "${table}" WHERE tenant_id = $1`, [A.tenantId]))[0].n);
      // The export's own "finished" and "downloaded" audit rows are written after its snapshot.
      if (table === "audit_logs") n -= Number((await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND entity_id = $2 AND action IN ('tenant.export', 'tenant.export.download')", [A.tenantId, x.id]))[0].n);
      expect({ table, n: manifest.tables[table] }).toEqual({ table, n });
      if (n > 0) {
        expect(Object.keys(t)).toEqual(expect.arrayContaining([`tables/${table}.json`, `tables/${table}.csv`]));
        const rows = JSON.parse(t[`tables/${table}.json`]!) as Record<string, unknown>[];
        expect(rows).toHaveLength(n);
        for (const r of rows) expect(r.tenant_id).toBe(A.tenantId);
      }
    }
    expect(manifest.rows).toBe(Object.values(manifest.tables as Record<string, number>).reduce((a, b) => a + b, 0));
  }, 180_000);

  it("contains no secrets: password hashes, TOTP, tokens, *_enc columns, webhook secrets, API key hashes", async () => {
    const A = await salon();
    await fillTenant(h.owner, A.tenantId, "QA17SEC");
    // Every secret-looking column of every tenant table gets a recognisable value (where its type and checks allow it).
    const cols = await q(
      `SELECT c.table_name AS t, c.column_name AS c, c.data_type AS dt FROM information_schema.columns c
        JOIN information_schema.columns k ON k.table_schema = c.table_schema AND k.table_name = c.table_name AND k.column_name = 'tenant_id'
        JOIN information_schema.tables bt ON bt.table_schema = c.table_schema AND bt.table_name = c.table_name AND bt.table_type = 'BASE TABLE'
       WHERE c.table_schema = 'public' AND c.data_type IN ('text', 'bytea', 'character varying')`,
    );
    const seeded: string[] = [];
    // What the markers replace, put back at the end: the suite shares its database with the others (salon_crm_apitest),
    // and a plain marker in a *_enc column would fail their "every *_enc value is ciphertext" checks.
    const originals: { t: string; c: string; rows: { id: string; v: unknown }[] }[] = [];
    for (const col of cols.filter((x) => SECRETISH.test(x.c))) {
      const v = col.dt === "bytea" ? Buffer.from(`QA17SECRET-${col.c}`) : `QA17SECRET-${col.c}-${randomUUID().slice(0, 6)}`;
      const before = await h.owner.query(`SELECT id::text AS id, "${col.c}" AS v FROM "${col.t}" WHERE tenant_id = $1`, [A.tenantId]).catch(() => null);
      const r = await h.owner.query(`UPDATE "${col.t}" SET "${col.c}" = $2 WHERE tenant_id = $1`, [A.tenantId, v]).catch(() => null);
      if (r?.rowCount) {
        seeded.push(`${col.t}.${col.c}`);
        originals.push({ t: col.t, c: col.c, rows: before?.rows ?? [] });
      }
    }
    try {
      // The owner's own credentials (users is not a tenant table, but team.json is built from it).
      const totp = encryptSecret(h.env.ENCRYPTION_KEY, TEST_TOTP_SECRET);
      await q("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [A.userId, totp]);
      const pwHash = (await q("SELECT password_hash FROM users WHERE id = $1", [A.userId]))[0].password_hash as string;
      // A webhook secret and an API key, as the app stores them.
      console.log(`[qa17b] secret columns seeded: ${seeded.join(", ")}`);
      expect(seeded).toEqual(expect.arrayContaining(["api_keys.key_hash", "webhooks_out.secret_enc", "wa_accounts.access_token_enc", "staff.gcal_refresh_token_enc", "invitations.token_hash"]));

      // 2FA is on now, so the export needs the authenticator code as well as the password.
      const x = await exportZip(A.token, { password: PASSWORD, code: await testTotp(h, A.userId) });
      const t = await texts(x.zip);
      const all = Object.values(t).join("\n");
      expect(all).not.toContain("QA17SECRET");
      expect(all).not.toContain(pwHash);
      expect(all).not.toContain(totp);
      expect(all).not.toContain(TEST_TOTP_SECRET);
      for (const [name, body] of Object.entries(t)) {
        if (!name.endsWith(".json")) continue;
        const v = JSON.parse(body);
        const rows: Record<string, unknown>[] = Array.isArray(v) ? v : [v];
        for (const r of rows) for (const k of Object.keys(r ?? {})) expect(SECRETISH.test(k) ? `${name}:${k}` : null).toBeNull();
      }
      const team = JSON.parse(t["team.json"]!);
      for (const m of team) expect(Object.keys(m).sort()).toEqual(["createdAt", "email", "id", "locale", "name", "phone", "role", "staffId", "status"]);
    } finally {
      for (const o of originals) for (const row of o.rows) await h.owner.query(`UPDATE "${o.t}" SET "${o.c}" = $2 WHERE id = $1::uuid`, [row.id, row.v]);
      const left: string[] = [];
      for (const o of originals) if ((await h.owner.query(`SELECT 1 FROM "${o.t}" WHERE tenant_id = $1 AND "${o.c}"::text LIKE '%QA17SECRET%'`, [A.tenantId])).rowCount) left.push(`${o.t}.${o.c}`);
      expect(left).toEqual([]);
    }
  }, 180_000);

  it("includes the salon's files byte for byte, never another salon's object (even when a row points at it), and survives a missing object", async () => {
    const A = await salon();
    const B = await salon();
    const ca = await aClient(A.tenantId);
    const cb = await aClient(B.tenantId);
    const photo = Buffer.from(`photo of A ${randomUUID()}`);
    const sig = Buffer.from(`signature of A ${randomUUID()}`);
    const logo = Buffer.from(`logo of A ${randomUUID()}`);
    const bFile = Buffer.from(`B's private photo ${randomUUID()}`);
    const kPhoto = `private/tenants/${A.tenantId}/clients/${ca}/qa-photo.png`;
    const kSig = `private/tenants/${A.tenantId}/clients/${ca}/consent-qa.png`;
    const kLogo = `tenants/${A.tenantId}/logo-qa.png`;
    const kB = `private/tenants/${B.tenantId}/clients/${cb}/b-photo.png`;
    const kGone = `private/tenants/${A.tenantId}/clients/${ca}/never-uploaded.png`;
    for (const [k, b] of [
      [kPhoto, photo],
      [kSig, sig],
      [kLogo, logo],
      [kB, bFile],
    ] as const)
      await put(k, b);
    await q("INSERT INTO client_files (tenant_id, client_id, url) VALUES ($1, $2, $3), ($1, $2, $4), ($1, $2, $5)", [A.tenantId, ca, kPhoto, kB, kGone]);
    const [form] = await q("INSERT INTO consent_forms (tenant_id, name, body_html) VALUES ($1, 'QA form', '<p>I agree</p>') RETURNING id", [A.tenantId]);
    await q("INSERT INTO consent_signatures (tenant_id, client_id, form_id, signature_url, signed_at) VALUES ($1, $2, $3, $4, now())", [A.tenantId, ca, form.id, kSig]);
    await q("UPDATE tenants SET logo_url = $2 WHERE id = $1", [A.tenantId, storage.publicUrl(kLogo)]);

    const x = await exportZip(A.token);
    const files = Object.keys(x.zip.files).filter((n) => n.startsWith("files/") && !x.zip.files[n]!.dir);
    expect(files.sort()).toEqual([`files/${kLogo}`, `files/${kPhoto.slice("private/".length)}`, `files/${kSig.slice("private/".length)}`].sort());
    expect((await x.zip.file(`files/${kPhoto.slice(8)}`)!.async("nodebuffer")).equals(photo)).toBe(true);
    expect((await x.zip.file(`files/${kSig.slice(8)}`)!.async("nodebuffer")).equals(sig)).toBe(true);
    expect((await x.zip.file(`files/${kLogo}`)!.async("nodebuffer")).equals(logo)).toBe(true);
    for (const n of Object.keys(x.zip.files)) expect(n).not.toContain(B.tenantId);
    const manifest = JSON.parse(await x.zip.file("manifest.json")!.async("string"));
    expect(manifest).toMatchObject({ files: 3, filesSkipped: 0 });
    expect(x.job.totals).toMatchObject({ files: 3 });
    // B's object is still there (an export only reads).
    expect((await storage.read(kB))!.equals(bFile)).toBe(true);
  }, 120_000);

  it("is refused to every non-owner role (403) and to an impersonating platform admin, and nothing is started or deleted", async () => {
    const o = await salon();
    const done = await exportZip(o.token);
    const roles: Record<string, string> = {};
    for (const role of ["manager", "receptionist", "staff"]) roles[role] = (await joinAs(h, o.token, role)).token;
    const routes = (tok: string) => [
      call(h, "POST", "/tenant/export", { token: tok, body: { password: PASSWORD } }),
      call(h, "GET", "/tenant/exports", { token: tok }),
      call(h, "GET", `/tenant/exports/${done.id}`, { token: tok }),
      call(h, "GET", `/tenant/exports/${done.id}/download`, { token: tok }),
      call(h, "DELETE", "/tenant", { token: tok, body: { confirm: o.slug, password: PASSWORD } }),
    ];
    for (const [role, tok] of Object.entries(roles)) {
      const rs = await Promise.all(routes(tok));
      expect({ role, statuses: rs.map((r) => r.status) }).toEqual({ role, statuses: [403, 403, 403, 403, 403] });
    }
    // No sign-in at all.
    expect((await call(h, "POST", "/tenant/export")).status).toBe(401);

    const tok = await adminToken();
    const imp = await call(h, "POST", `/admin/tenants/${o.tenantId}/impersonate`, { token: tok, body: { reason: "QA 17b export check" } });
    if (imp.status !== 201 && imp.status !== 200) throw new Error(`impersonate: ${imp.status} ${JSON.stringify(imp.body)}`);
    const itok = imp.body.accessToken as string;
    try {
      const rs = await Promise.all([...routes(itok), call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: itok })]);
      expect(rs.map((r) => r.status)).toEqual([403, 403, 403, 403, 403, 403]);
      for (const r of rs) expect(r.body.error.code).toBe("IMPERSONATION_FORBIDDEN");
    } finally {
      await call(h, "POST", "/impersonation/stop", { token: itok });
    }
    expect(Number((await q("SELECT count(*)::int AS n FROM export_jobs WHERE tenant_id = $1 AND type = 'tenant.zip'", [o.tenantId]))[0].n)).toBe(1);
    expect((await q("SELECT deleted_at FROM tenants WHERE id = $1", [o.tenantId]))[0].deleted_at).toBeNull();
  }, 120_000);

  it("a stored export whose file points into another salon's folder is never served (404)", async () => {
    const A = await salon();
    const B = await salon();
    const xb = await exportZip(B.token);
    const xa = await exportZip(A.token);
    const bKey = (await q("SELECT file_url FROM export_jobs WHERE id = $1", [xb.id]))[0].file_url as string;
    await q("UPDATE export_jobs SET file_url = $2 WHERE id = $1", [xa.id, bKey]);
    expect((await download(A.token, xa.id)).status).toBe(404);
  }, 120_000);

  it("one export at a time: while one is running a new request gets that one back", async () => {
    const o = await salon();
    const [running] = await q("INSERT INTO export_jobs (tenant_id, type, status, params) VALUES ($1, 'tenant.zip', 'running', '{}') RETURNING id", [o.tenantId]);
    // Three requests: exactly the salon's daily export allowance (3), all with the owner's password.
    const rs = await Promise.all([1, 2, 3].map(() => call(h, "POST", "/tenant/export", { token: o.token, body: { password: PASSWORD } })));
    for (const r of rs) expect(r.body.id).toBe(running.id);
    expect(Number((await q("SELECT count(*)::int AS n FROM export_jobs WHERE tenant_id = $1", [o.tenantId]))[0].n)).toBe(1);
    await q("UPDATE export_jobs SET status = 'failed' WHERE id = $1", [running.id]);
  });

  it("export needs the owner's password: a missing or wrong one is refused and starts nothing", async () => {
    const o = await salon();
    const proof = await call(h, "GET", "/tenant/exports", { token: o.token });
    expect(proof.body.proof).toEqual({ password: true, emailCode: false, totp: false });
    const none = await call(h, "POST", "/tenant/export", { token: o.token });
    const empty = await call(h, "POST", "/tenant/export", { token: o.token, body: {} });
    const blank = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: "" } });
    const wrong = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: `${PASSWORD}x` } });
    for (const [name, r] of Object.entries({ none, empty, blank, wrong })) expect({ name, status: r.status, code: r.body?.error?.code }).toEqual({ name, status: 400, code: "VALIDATION_ERROR" });
    expect(wrong.body.error.fields?.password).toBeTruthy();
    expect(Number((await q("SELECT count(*)::int AS n FROM export_jobs WHERE tenant_id = $1", [o.tenantId]))[0].n)).toBe(0);
    // Refused proofs don't use up the day's allowance: the right password still works.
    await h.redis.del(`bf:tenant-export:${o.userId}`);
    await startExport(o.token);
  });

  it("with 2FA on, the password alone is refused for both export and delete; password + authenticator code works", async () => {
    const o = await salon();
    await q("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [o.userId, encryptSecret(h.env.ENCRYPTION_KEY, TEST_TOTP_SECRET)]);
    expect((await call(h, "GET", "/tenant/exports", { token: o.token })).body.proof).toEqual({ password: true, emailCode: false, totp: true });
    const ex = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: PASSWORD } });
    expect({ status: ex.status, code: ex.body?.error?.code }).toEqual({ status: 400, code: "MFA_REQUIRED" });
    const exBad = await call(h, "POST", "/tenant/export", { token: o.token, body: { password: PASSWORD, code: "000000" === (await testTotp(h, o.userId)) ? "111111" : "000000" } });
    expect({ status: exBad.status, code: exBad.body?.error?.code }).toEqual({ status: 400, code: "MFA_REQUIRED" });
    const dl = await del(o);
    expect({ status: dl.status, code: dl.body?.error?.code }).toEqual({ status: 400, code: "MFA_REQUIRED" });
    // A wrong password with a right code is still refused (the password is checked first).
    const wrongPw = await del(o, { confirm: o.slug, password: `${PASSWORD}x`, code: await testTotp(h, o.userId) });
    expect(wrongPw.status).toBe(400);
    expect(Number((await q("SELECT count(*)::int AS n FROM export_jobs WHERE tenant_id = $1", [o.tenantId]))[0].n)).toBe(0);
    expect(await deletedAt(o.tenantId)).toBeNull();
    await h.redis.del(`bf:tenant-export-2fa:${o.userId}`, `bf:tenant-delete-2fa:${o.userId}`, `bf:tenant-delete:${o.userId}`);
    // Both together: the export runs, then the salon is deleted.
    const id = await startExport(o.token, { password: PASSWORD, code: await testTotp(h, o.userId) });
    expect((await waitExport(o.token, id)).status).toBe("completed");
    const ok = await del(o, { confirm: o.slug, password: PASSWORD, code: await testTotp(h, o.userId) });
    expect(ok.status).toBe(200);
    expect(await deletedAt(o.tenantId)).not.toBeNull();
  });

  it("a Google-only owner (no password) needs the emailed 6-digit code for export and delete", async () => {
    const o = await salon();
    const pwUser = await salon();
    await q("UPDATE users SET password_hash = NULL WHERE id = $1", [o.userId]);
    expect((await call(h, "GET", "/tenant/exports", { token: o.token })).body.proof).toEqual({ password: false, emailCode: true, totp: false });
    // Without the code (a password is meaningless here): refused, on the emailCode field.
    for (const body of [{}, { password: PASSWORD }]) {
      const r = await call(h, "POST", "/tenant/export", { token: o.token, body });
      expect({ status: r.status, field: Boolean(r.body?.error?.fields?.emailCode) }).toEqual({ status: 400, field: true });
    }
    const d0 = await del(o, { confirm: o.slug, password: PASSWORD });
    expect({ status: d0.status, field: Boolean(d0.body?.error?.fields?.emailCode) }).toEqual({ status: 400, field: true });
    // An owner who has a password can't ask for a code.
    const pw = await call(h, "POST", "/tenant/reauth-code", { token: pwUser.token });
    expect({ status: pw.status, code: pw.body?.error?.code }).toEqual({ status: 409, code: "PASSWORD_SET" });

    const codeFrom = async (notSubject?: string) => {
      for (let i = 0; i < 50; i++) {
        const m = await lastMail(h, o.email, "tenant_reauth_code");
        if (m && m.subject !== notSubject) return { subject: m.subject, code: /\b(\d{6})\b/.exec(m.subject)![1]! };
        await sleep(20);
      }
      throw new Error("no reauth code mail");
    };
    const sent = await call(h, "POST", "/tenant/reauth-code", { token: o.token });
    expect([200, 201]).toContain(sent.status);
    const again = await call(h, "POST", "/tenant/reauth-code", { token: o.token });
    expect(again.status).toBe(429); // one a minute
    const m1 = await codeFrom();
    const wrong = String((Number(m1.code) + 1) % 1_000_000).padStart(6, "0");
    const bad = await call(h, "POST", "/tenant/export", { token: o.token, body: { emailCode: wrong } });
    expect({ status: bad.status, field: Boolean(bad.body?.error?.fields?.emailCode) }).toEqual({ status: 400, field: true });
    expect(Number((await q("SELECT count(*)::int AS n FROM export_jobs WHERE tenant_id = $1", [o.tenantId]))[0].n)).toBe(0);
    const id = await startExport(o.token, { emailCode: m1.code });
    expect((await waitExport(o.token, id)).status).toBe("completed");
    // A code works once.
    const reuse = await del(o, { confirm: o.slug, emailCode: m1.code });
    expect(reuse.status).toBe(400);
    expect(await deletedAt(o.tenantId)).toBeNull();
    // A fresh code (the one-a-minute resend lock cleared by the test, not waited out) deletes the salon.
    await h.redis.del(`reauth:sent:${o.userId}`);
    expect([200, 201]).toContain((await call(h, "POST", "/tenant/reauth-code", { token: o.token })).status);
    const m2 = await codeFrom(m1.subject);
    expect((await del(o, { confirm: o.slug, emailCode: m2.code })).status).toBe(200);
    expect(await deletedAt(o.tenantId)).not.toBeNull();
  });

  it("an empty salon (just registered) exports cleanly: settings, team, manifest, no files", async () => {
    const o = await salon();
    const x = await exportZip(o.token);
    const t = await texts(x.zip);
    expect(Object.keys(t)).toEqual(expect.arrayContaining(["README.txt", "manifest.json", "salon.json", "team.json"]));
    const manifest = JSON.parse(t["manifest.json"]!);
    expect(manifest).toMatchObject({ tenantId: o.tenantId, files: 0, filesSkipped: 0 });
    expect(manifest.tables.clients).toBe(0);
    for (const [table, n] of Object.entries(manifest.tables as Record<string, number>)) {
      expect({ table, json: `tables/${table}.json` in t }).toEqual({ table, json: n > 0 });
    }
    expect(Object.keys(x.zip.files).some((n) => n.startsWith("files/"))).toBe(false);
    expect(JSON.parse(t["team.json"]!)).toHaveLength(1);
  }, 60_000);

  it("keeps unicode exactly and makes formula cells (= + - @ tab CR at the start) safe in CSV, not in JSON", async () => {
    const o = await salon();
    const names = ['=HYPERLINK("http://evil.test","click")', "+SUM(A1:A9)", "-2+3+cmd|' /C calc'!A0", "@SUM(1+1)", "\t=1+2", "\r=1+2", "Zoë Ñúñez", "प्रिया शर्मा", "محمد علي", "李小龍 🌸💇‍♀️", 'Comma, "quoted" and\nnewline', "plain"];
    for (const n of names) await q("INSERT INTO clients (tenant_id, first_name, notes) VALUES ($1, $2, $3)", [o.tenantId, n, n]);
    const x = await exportZip(o.token);
    const json = JSON.parse(await x.zip.file("tables/clients.json")!.async("string")) as { first_name: string; notes: string }[];
    expect(json.map((r) => r.first_name).sort()).toEqual([...names].sort());
    const raw = await x.zip.file("tables/clients.csv")!.async("string");
    expect(raw.charCodeAt(0)).toBe(0xfeff);
    const rows = parseCsv(raw);
    const head = rows[0]!;
    const fi = head.indexOf("first_name");
    const ni = head.indexOf("notes");
    expect(fi).toBeGreaterThanOrEqual(0);
    const got = rows.slice(1).filter((r) => r.length === head.length);
    expect(got).toHaveLength(names.length);
    for (const n of names) {
      const want = /^[=+\-@\t\r]/.test(n) ? `'${n}` : n;
      const row = got.find((r) => r[fi] === want);
      expect({ n, found: Boolean(row) }).toEqual({ n, found: true });
      expect(row![ni]).toBe(want);
    }
    // No cell anywhere in any CSV starts with a formula character.
    for (const name of Object.keys(x.zip.files).filter((n) => n.endsWith(".csv"))) {
      for (const r of parseCsv(await x.zip.file(name)!.async("string"))) for (const c of r) expect(/^[=+\-@\t\r]/.test(c) ? `${name}: ${c}` : null).toBeNull();
    }
  }, 60_000);

  it("a large salon (5,000 clients, 5,000 notes) exports in under a minute without blowing up memory", async () => {
    const o = await salon();
    await q("INSERT INTO clients (tenant_id, first_name, last_name, email, notes) SELECT $1, 'Bulk' || g, 'Client', 'bulk' || g || '@qa17.test', repeat('note ', 20) FROM generate_series(1, 5000) g", [o.tenantId]);
    await q("INSERT INTO client_notes (tenant_id, client_id, body) SELECT tenant_id, id, 'A longer note about the client ' || id FROM clients WHERE tenant_id = $1", [o.tenantId]).catch(async () =>
      q("INSERT INTO client_notes (tenant_id, client_id, body, author_id) SELECT c.tenant_id, c.id, 'A note ' || c.id, $2 FROM clients c WHERE c.tenant_id = $1", [o.tenantId, o.userId]),
    );
    if (global.gc) global.gc();
    const rss0 = process.memoryUsage().rss;
    let peak = rss0;
    const timer = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 50);
    const t0 = Date.now();
    try {
      const id = await startExport(o.token);
      const job = await waitExport(o.token, id, 120_000);
      const ms = Date.now() - t0;
      expect(job.status).toBe("completed");
      const d = await download(o.token, id);
      const manifest = JSON.parse(await d.zip!.file("manifest.json")!.async("string"));
      expect(manifest.tables.clients).toBe(5000);
      expect(manifest.tables.client_notes).toBe(5000);
      const csvLines = parseCsv(await d.zip!.file("tables/clients.csv")!.async("string")).length;
      expect(csvLines).toBe(5001);
      console.log(`[qa17b] large export: ${ms} ms, zip ${d.bytes} bytes, RSS +${Math.round((peak - rss0) / 1048576)} MB at peak`);
      expect(ms).toBeLessThan(60_000);
      expect(peak - rss0).toBeLessThan(512 * 1048576);
    } finally {
      clearInterval(timer);
    }
  }, 180_000);
});

/* ==================================================================================================== deletion */

const del = (s: { token: string; slug: string }, body: Record<string, unknown> = { confirm: s.slug, password: PASSWORD }) => call(h, "DELETE", "/tenant", { token: s.token, body });
const deletedAt = async (id: string) => (await q("SELECT deleted_at FROM tenants WHERE id = $1", [id]))[0]?.deleted_at ?? null;

describe("salon deletion: refusals", () => {
  it("refuses a wrong slug (another salon's, a near miss, blank) and a wrong or missing password, and locks after five wrong passwords", async () => {
    const o = await salon();
    const other = await salon();
    for (const confirm of [other.slug, `${o.slug}x`, o.slug.slice(0, -1), `${o.tenantId}`]) {
      const r = await del(o, { confirm, password: PASSWORD });
      expect({ confirm, status: r.status }).toEqual({ confirm, status: 400 });
    }
    expect((await del(o, { confirm: "   ", password: PASSWORD })).status).toBe(400);
    expect((await del(o, { confirm: o.slug, password: "" })).status).toBe(400);
    expect((await del(o, { confirm: o.slug })).status).toBe(400);
    // Five wrong passwords, then even the right one waits.
    await h.redis.del(`bf:tenant-delete:${o.userId}`);
    for (let i = 0; i < 5; i++) expect((await del(o, { confirm: o.slug, password: `wrong-${i}` })).status).toBe(400);
    const locked = await del(o);
    console.log(`[qa17b] delete after 5 wrong passwords: ${locked.status} ${locked.body?.error?.code}`);
    expect(locked.status).toBe(429);
    expect(await deletedAt(o.tenantId)).toBeNull();
    expect(await deletedAt(other.tenantId)).toBeNull();
    expect((await q("SELECT 1 FROM audit_logs WHERE tenant_id = $1 AND action = 'tenant.delete'", [o.tenantId])).length).toBe(0);
  });

  it("needs the second factor when the owner has 2FA on (a password alone must not delete the salon)", async () => {
    const o = await salon();
    await q("UPDATE users SET totp_secret_enc = $2 WHERE id = $1", [o.userId, encryptSecret(h.env.ENCRYPTION_KEY, TEST_TOTP_SECRET)]);
    const r = await del(o);
    console.log(`[qa17b] 2FA owner, delete with slug + password only: ${r.status} ${JSON.stringify(r.body?.error ?? r.body)}`);
    // Restore whatever happened so later tests are unaffected.
    if (r.status === 200) await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: o.token });
    expect(r.status).not.toBe(200);
    expect(r.body?.error?.code).toBe("MFA_REQUIRED");
  });

  it("refuses while a live subscription runs (active, trialing, past due), allows it once cancelling or cancelled", async () => {
    const o = await salon();
    const [sub] = await q("INSERT INTO subscriptions (tenant_id, provider, provider_subscription_id, status) VALUES ($1, 'stripe', $2, 'active') RETURNING id", [o.tenantId, `sub_qa17_${o.tenantId.slice(0, 8)}`]);
    for (const status of ["active", "trialing", "past_due"]) {
      await q('UPDATE subscriptions SET status = $2::"SubscriptionStatus" WHERE id = $1', [sub.id, status]).catch(async () => q("UPDATE subscriptions SET status = $2 WHERE id = $1", [sub.id, status]));
      const r = await del(o);
      expect({ status, http: r.status, code: r.body?.error?.code }).toEqual({ status, http: 409, code: "SUBSCRIPTION_ACTIVE" });
    }
    expect(await deletedAt(o.tenantId)).toBeNull();
    await q("UPDATE subscriptions SET status = 'active', cancel_at_period_end = true WHERE id = $1", [sub.id]).catch(async () => q("UPDATE subscriptions SET cancel_at_period_end = true WHERE id = $1", [sub.id]));
    expect((await del(o)).status).toBe(200);
  });
});

describe("salon deletion: soft delete hides the salon from everyone", () => {
  const APP_SECRET = "fake-meta-app-secret-for-tests";
  const hook = (payload: string) =>
    h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
  let wseq = 0;
  async function waMessage(phoneNumberId: string, wabaId: string) {
    const from = `1647555${String(1000 + (++wseq % 9000))}`;
    const value = {
      messaging_product: "whatsapp",
      metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId },
      contacts: [{ profile: { name: "QA" }, wa_id: from }],
      messages: [{ from, id: `wamid.qa17b.${Date.now()}.${wseq}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body: "hi" } }],
    };
    const r = await hook(JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: wabaId, changes: [{ field: "messages", value }] }] }));
    expect(r.statusCode).toBe(200);
    return r.json().routed as number;
  }

  it("public booking page, custom domain, WhatsApp, voice routing, scheduled jobs, queued messages, the team and the owner's salon list", async () => {
    const X = await salonIn(h);
    const [xi] = await q("SELECT t.slug::text AS slug, m.user_id FROM tenants t JOIN memberships m ON m.tenant_id = t.id AND m.role = 'owner' WHERE t.id = $1", [X.tenantId]);
    const s = { token: X.token, slug: xi.slug as string, tenantId: X.tenantId, userId: xi.user_id as string };
    const email = (await q("SELECT email FROM users WHERE id = $1", [s.userId]))[0].email as string;
    const DAY = nextWeekday(3);
    const tomorrow = new Date(Date.now() + DAY_MS);
    // Things the salon has going on: a WhatsApp number, a phone number, a verified domain, a booking, a queued message,
    // a snoozed conversation, a task due, a scheduled campaign.
    const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
    expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
    const e164 = `+1437${String(Date.now() % 10_000_000).padStart(7, "0")}`;
    await q("INSERT INTO phone_numbers (tenant_id, e164, provider) VALUES ($1, $2, 'twilio')", [s.tenantId, e164]);
    const host = `book-${s.tenantId.slice(0, 8)}.qa17b.test`;
    await q("UPDATE tenants SET custom_domain = $2, domain_verified_at = now() WHERE id = $1", [s.tenantId, host]);
    const appt = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [X.svc.cut], staffId: X.staff[0], startsAt: at(DAY, "11:00"), client: { firstName: "Hidden", lastName: "Client", email: "hidden.client@qa17b.test" } } });
    expect(appt.status).toBe(201);
    const [n] = await q(
      "INSERT INTO notification_log (tenant_id, event, channel, recipient, dedupe_key, subject, body, status) VALUES ($1, 'qa17b_client_notice', 'email', 'client@qa17b.test', $2, 'Hello', 'A message to a client', 'queued') RETURNING id",
      [s.tenantId, `qa17b:${randomUUID()}`],
    );
    await q("INSERT INTO conversations (tenant_id, channel, status, snoozed_until) VALUES ($1, 'whatsapp', 'snoozed', now() - interval '1 minute')", [s.tenantId]).catch((e) => console.log(`[qa17b] conversation seed: ${String(e)}`));
    await q("INSERT INTO tasks (tenant_id, title, assignee_user_id, due_at) VALUES ($1, 'QA task', $2, now() - interval '1 minute')", [s.tenantId, s.userId]).catch((e) => console.log(`[qa17b] task seed: ${String(e)}`));
    await q("INSERT INTO campaigns (tenant_id, name, channel, status, scheduled_at) VALUES ($1, 'QA campaign', 'email', 'scheduled', now() - interval '1 minute')", [s.tenantId]).catch((e) => console.log(`[qa17b] campaign seed: ${String(e)}`));

    const jobs: Record<string, string> = {
      app_reminders_due: `SELECT tenant_id FROM app_reminders_due($1::timestamptz - interval '30 days', $1::timestamptz + interval '30 days', 100000)`,
      app_notifications_waiting: "SELECT tenant_id FROM app_notifications_waiting(1000)",
      app_conversations_wake: "SELECT tenant_id FROM app_conversations_wake(now(), 1000)",
      app_tasks_due: "SELECT tenant_id FROM app_tasks_due(now(), interval '1 hour', 100000)",
      app_campaigns_due: "SELECT tenant_id FROM app_campaigns_due(now(), 100000)",
      app_billing_scan: "SELECT tenant_id FROM app_billing_scan(NULL, 100000)",
      app_rpt_tenants: "SELECT * FROM app_rpt_tenants()",
      app_team_whatsapp_tenants: "SELECT tenant_id FROM app_team_whatsapp_tenants()",
      app_wa_cost_tenants: "SELECT tenant_id FROM app_wa_cost_tenants()",
    };
    const sees = async () => {
      const out: Record<string, boolean | string> = {};
      for (const [fn, sql] of Object.entries(jobs)) {
        try {
          const rows = await q(sql, sql.includes("$1") ? [tomorrow.toISOString()] : []);
          out[fn] = rows.some((r) => (r.tenant_id ?? r.id) === s.tenantId);
        } catch (e) {
          out[fn] = `error: ${String(e).slice(0, 120)}`;
        }
      }
      return out;
    };
    let bookSeq = 0;
    const routes = async () => ({
      page: (await call(h, "GET", `/public/${s.slug}`)).status,
      availability: (await call(h, "GET", `/public/${s.slug}/availability?serviceIds=${X.svc.cut}&date=${DAY}`)).status,
      book: (await call(h, "POST", `/public/${s.slug}/bookings`, { body: { serviceIds: [X.svc.cut], startsAt: at(DAY, `1${4 + (++bookSeq % 5)}:00`), firstName: "Late", lastName: "Booker", phone: "+14165550177", email: "late@qa17b.test" } })).status,
      waStored: Number((await q("SELECT ((SELECT count(*) FROM messages WHERE tenant_id = $1) + (SELECT count(*) FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp'))::int AS n", [s.tenantId]))[0].n),
      host: (await q("SELECT app_tenant_by_host($1) AS id", [host]))[0].id,
      voice: (await q("SELECT app_tenant_by_phone_number($1) AS id", [e164]))[0].id,
      wa: await waMessage(su.phoneNumberId, su.wabaId),
      team: (await call(h, "GET", "/clients", { token: s.token })).status,
    });

    const before = await sees();
    const r0 = await routes();
    console.log(`[qa17b] before delete: ${JSON.stringify({ ...before, ...r0 })}`);
    expect(r0).toMatchObject({ page: 200, availability: 200, host: s.tenantId, voice: s.tenantId, wa: 1, team: 200 });

    expect((await del(s)).status).toBe(200);
    const after = await sees();
    const r1 = await routes();
    await sleep(800); // let the inbound WhatsApp handling finish
    const waStoredAfter = Number((await q("SELECT ((SELECT count(*) FROM messages WHERE tenant_id = $1) + (SELECT count(*) FROM notification_log WHERE tenant_id = $1 AND channel = 'whatsapp'))::int AS n", [s.tenantId]))[0].n);
    console.log(`[qa17b] after delete: ${JSON.stringify({ ...after, ...r1, waStoredAfter })}`);
    const problems: string[] = [];
    const want = (what: string, ok: boolean, got: unknown) => ok || problems.push(`${what}: got ${JSON.stringify(got)}`);
    // Everything that saw the salon before must not see it now.
    for (const fn of Object.keys(jobs)) if (before[fn] === true) want(`scheduled job ${fn} skips the deleted salon`, after[fn] === false, after[fn]);
    want("booking page 404", r1.page === 404, r1.page);
    want("availability 404", r1.availability === 404, r1.availability);
    want("booking refused", r1.book === 404, r1.book);
    want("custom domain lookup null", r1.host === null, r1.host);
    want("team refused (403)", r1.team === 403, r1.team);
    want("WhatsApp message to the deleted salon's number not routed", r1.wa === 0, r1.wa);
    want("nothing stored or answered on WhatsApp for the deleted salon (inbox messages, bot replies)", waStoredAfter === r1.waStored, { before: r1.waStored, after: waStoredAfter });
    // The voice lookup itself: the voice service also checks deleted_at after it (incoming-calls.ts salonOpen), so a
    // non-null id here is mitigated there (code read; the voice app isn't run here).
    if (r1.voice) console.log(`[qa17b] NOTE app_tenant_by_phone_number still returns a deleted salon (${r1.voice}); voice's salonOpen() refuses it`);

    // A message already queued before the deletion is not sent to the salon's client afterwards.
    const notify = h.app.get(NotifyService);
    const o = await notify.attempt(s.tenantId, n.id, { once: true }).catch((e: unknown) => ({ status: `threw ${String(e)}` }) as any);
    const [nrow] = await q("SELECT status, error FROM notification_log WHERE id = $1", [n.id]);
    console.log(`[qa17b] queued message after delete: attempt=${JSON.stringify(o)} row=${JSON.stringify(nrow)}`);
    want("queued client message not sent after deletion", nrow.status !== "sent", nrow);

    // The owner still signs in, but the salon is in no list and can't be switched to.
    const li = await login(h, email);
    expect(li.status).toBe(200);
    want("session has no salon", li.body.tenant === null, li.body.tenant?.id);
    want("no salons listed at sign-in", li.body.tenants?.length === 0, li.body.tenants);
    const mine = (await call(h, "GET", "/me/tenants", { token: li.token })).body.data;
    want("me/tenants empty", mine?.length === 0, mine);
    const sw = (await call(h, "POST", "/me/switch-tenant", { token: li.token, body: { tenantId: s.tenantId } })).status;
    want("switch-tenant refused", sw === 403, sw);

    // Restored: back for everyone.
    expect((await call(h, "POST", `/me/tenants/${s.tenantId}/restore`, { token: li.token })).status).toBe(200);
    const r2 = await routes();
    expect(r2).toMatchObject({ page: 200, availability: 200, host: s.tenantId, wa: 1, team: 200 });
    const again = await sees();
    for (const fn of Object.keys(jobs)) if (before[fn] === true && fn !== "app_notifications_waiting") expect({ fn, sees: again[fn] }).toEqual({ fn, sees: true });
    expect(problems).toEqual([]);
  }, 180_000);
});

describe("salon deletion: restore window and the purge job", () => {
  const purgeJob = (tid: string) => (data as any).purgeQ.queue.getJob(`purge-${tid}`);

  it("schedules the purge 30 days out, cancels it on restore and schedules it again on a second delete", async () => {
    const o = await salon();
    expect((await del(o)).status).toBe(200);
    const j = await purgeJob(o.tenantId);
    expect(j).toBeTruthy();
    expect(Math.abs((j.opts.delay as number) - 30 * DAY_MS)).toBeLessThan(60_000);
    expect(await j.getState()).toBe("delayed");
    expect((await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: o.token })).status).toBe(200);
    expect(await purgeJob(o.tenantId)).toBeFalsy();
    expect((await del(o)).status).toBe(200);
    expect(await purgeJob(o.tenantId)).toBeTruthy();
    expect((await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: o.token })).status).toBe(200);
  });

  it("restores on day 29; someone who isn't a member gets 404", async () => {
    const o = await salon();
    const stranger = await salon();
    expect((await del(o)).status).toBe(200);
    await q("UPDATE tenants SET deleted_at = now() - interval '29 days' WHERE id = $1", [o.tenantId]);
    expect((await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: stranger.token })).status).toBe(404);
    expect((await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: o.token })).status).toBe(200);
    expect(await deletedAt(o.tenantId)).toBeNull();
    expect((await call(h, "GET", `/public/${o.slug}`)).status).not.toBe(404);
  });

  it("probe: after the 30-day window (purge not yet run, e.g. Redis lost the job) a restore should be refused", async () => {
    const o = await salon();
    expect((await del(o)).status).toBe(200);
    await q("UPDATE tenants SET deleted_at = now() - interval '31 days' WHERE id = $1", [o.tenantId]);
    const r = await call(h, "POST", `/me/tenants/${o.tenantId}/restore`, { token: o.token });
    console.log(`[qa17b] restore on day 31 (unpurged): ${r.status} ${JSON.stringify(r.body)}`);
    expect(r.status).not.toBe(200);
    expect({ status: r.status, code: r.body?.error?.code }).toEqual({ status: 410, code: "RESTORE_WINDOW_OVER" });
  });
});

describe("salon deletion: the purge", () => {
  it("empties every tenant table for the salon, deletes its files, leaves other salons untouched, and is audited", async () => {
    const X = await salon();
    const Y = await salon();
    const fx = await fillTenant(h.owner, X.tenantId, "QA17PX");
    await fillTenant(h.owner, Y.tenantId, "QA17PY");
    const tables = await tenantTables(h.owner);
    console.log(`[qa17b] purge: ${fx.filled.length}/${tables.length} tables filled for X`);
    // X's files: a client photo, a consent signature, an import, a client export, the data export and its logo; Y's
    // photo, referenced by a row of X (a key outside X's folder must never be deleted by X's purge).
    const cx = await aClient(X.tenantId);
    const cy = await aClient(Y.tenantId);
    const xKeys = [
      `private/tenants/${X.tenantId}/clients/${cx}/p.png`,
      `private/tenants/${X.tenantId}/clients/${cx}/consent-1.png`,
      `private/tenants/${X.tenantId}/imports/i.csv`,
      `private/tenants/${X.tenantId}/exports/e.csv`,
      `tenants/${X.tenantId}/logo-1.png`,
    ];
    const yKey = `private/tenants/${Y.tenantId}/clients/${cy}/y.png`;
    const yLogo = `tenants/${Y.tenantId}/logo-y.png`;
    for (const k of [...xKeys, yKey, yLogo]) await put(k, `bytes of ${k}`);
    await q("INSERT INTO client_files (tenant_id, client_id, url) VALUES ($1, $2, $3), ($1, $2, $4)", [X.tenantId, cx, xKeys[0], yKey]);
    const [form] = await q("SELECT id FROM consent_forms WHERE tenant_id = $1 LIMIT 1", [X.tenantId]);
    await q("INSERT INTO consent_signatures (tenant_id, client_id, form_id, signature_url, signed_at) VALUES ($1, $2, $3, $4, now())", [X.tenantId, cx, form.id, xKeys[1]]);
    await q("INSERT INTO import_jobs (tenant_id, type, file_url) SELECT $1, type, $2 FROM import_jobs LIMIT 1", [X.tenantId, xKeys[2]]).catch(async () =>
      q('INSERT INTO import_jobs (tenant_id, type, file_url) VALUES ($1, (SELECT (enum_range(NULL::"ImportType"))[1]), $2)', [X.tenantId, xKeys[2]]).catch((e) => console.log(`[qa17b] import job seed: ${String(e)}`)),
    );
    await q("INSERT INTO export_jobs (tenant_id, type, status, params, file_url) VALUES ($1, 'clients', 'completed', '{}', $2)", [X.tenantId, xKeys[3]]);
    await q("UPDATE tenants SET logo_url = $2 WHERE id = $1", [X.tenantId, storage.publicUrl(xKeys[4]!)]);
    await q("UPDATE tenants SET logo_url = $2 WHERE id = $1", [Y.tenantId, storage.publicUrl(yLogo)]);
    const tx = await exportZip(X.token);
    const zipKey = (await q("SELECT file_url FROM export_jobs WHERE id = $1", [tx.id]))[0].file_url as string;
    // Y's background jobs (the knowledge base rebuilt after set-up) must settle before its rows are fingerprinted.
    await noSync(Y.tenantId);
    let yBefore = await fingerprint(h.owner, Y.tenantId, tables);
    for (let i = 0; i < 40; i++) {
      await sleep(500);
      const f = await fingerprint(h.owner, Y.tenantId, tables);
      if (JSON.stringify(f) === JSON.stringify(yBefore)) break;
      yBefore = f;
    }
    const yTenantRow = JSON.stringify((await q("SELECT * FROM tenants WHERE id = $1", [Y.tenantId]))[0]);
    // A platform invoice of X: kept after the purge (tax records, 6 years), without its salon but labelled.
    const xName = (await q("SELECT name FROM tenants WHERE id = $1", [X.tenantId]))[0].name as string;
    const [inv] = await q("INSERT INTO platform_invoices (tenant_id, amount, issued_at) VALUES ($1, 49.00, now()) RETURNING id", [X.tenantId]);
    const xDir = join(dir, "private", "tenants", X.tenantId);
    expect(walk(xDir).length).toBeGreaterThanOrEqual(5);

    expect((await del(X)).status).toBe(200);
    // Not before day 30 ...
    expect(await data.purge(X.tenantId, new Date(Date.now() + 30 * DAY_MS - 60_000))).toEqual({ purged: false, files: 0 });
    // ... and after it.
    const done = await data.purge(X.tenantId, new Date(Date.now() + 30 * DAY_MS + 60_000));
    expect(done.purged).toBe(true);
    expect(done.files).toBe(6); // the 5 keys above + the data export (Y's key is skipped)

    // Every tenant table is empty for X; no uuid column anywhere still names X.
    for (const t of tables) expect({ t, n: Number((await q(`SELECT count(*)::int AS n FROM "${t}" WHERE tenant_id = $1`, [X.tenantId]))[0].n) }).toEqual({ t, n: 0 });
    const uuidCols = await q(
      "SELECT table_name AS t, column_name AS c FROM information_schema.columns c JOIN information_schema.tables USING (table_schema, table_name) WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND data_type = 'uuid'",
    );
    const left: string[] = [];
    for (const { t, c } of uuidCols) {
      if (t === "platform_invoices" && c === "tenant_ref") continue; // kept on purpose (D53): checked below
      const n = Number((await q(`SELECT count(*)::int AS n FROM "${t}" WHERE "${c}" = $1`, [X.tenantId]))[0].n);
      if (n) left.push(`${t}.${c}=${n}`);
    }
    expect(left).toEqual([]);
    const kept = await q("SELECT tenant_id, tenant_ref, tenant_name, amount::text AS amount FROM platform_invoices WHERE id = $1", [inv.id]);
    expect(kept).toEqual([{ tenant_id: null, tenant_ref: X.tenantId, tenant_name: xName, amount: "49.00" }]);
    expect(Number((await q("SELECT count(*)::int AS n FROM platform_invoices WHERE tenant_ref = $1 AND tenant_id IS NOT NULL", [X.tenantId]))[0].n)).toBe(0);
    // X's owner belonged to no other salon: deleted, and can no longer sign in.
    expect(await q("SELECT id FROM users WHERE id = $1", [X.userId])).toEqual([]);
    expect((await login(h, X.email)).status).toBe(401);
    // X's files are gone, Y's are not.
    for (const k of [...xKeys, zipKey]) expect({ k, there: (await storage.read(k)) !== null }).toEqual({ k, there: false });
    expect(walk(xDir)).toEqual([]);
    expect(walk(join(dir, "tenants", X.tenantId))).toEqual([]);
    expect((await storage.read(yKey))?.toString()).toBe(`bytes of ${yKey}`);
    expect((await storage.read(yLogo))?.toString()).toBe(`bytes of ${yLogo}`);
    // Y untouched, row for row.
    expect(await fingerprint(h.owner, Y.tenantId, tables)).toEqual(yBefore);
    expect(JSON.stringify((await q("SELECT * FROM tenants WHERE id = $1", [Y.tenantId]))[0])).toBe(yTenantRow);
    // Audited without a salon, under the owner who deleted it.
    const audit = await q("SELECT tenant_id, user_id, diff FROM audit_logs WHERE action = 'tenant.purged' AND entity_id = $1", [X.tenantId]);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ tenant_id: null, user_id: X.userId, diff: { slug: X.slug, files: 6 } });
    // Running it again does nothing.
    expect(await data.purge(X.tenantId, new Date(Date.now() + 40 * DAY_MS))).toEqual({ purged: false, files: 0 });
  }, 240_000);

  it("a salon deleted outside the app (no tenant.delete audit row) is still audited when purged", async () => {
    const o = await salon();
    await q("UPDATE tenants SET deleted_at = now() - interval '31 days' WHERE id = $1", [o.tenantId]);
    const r = await data.purge(o.tenantId);
    expect(r.purged).toBe(true);
    const audit = await q("SELECT tenant_id, user_id, diff FROM audit_logs WHERE action = 'tenant.purged' AND entity_id = $1", [o.tenantId]);
    console.log(`[qa17b] purge without a tenant.delete record: audit rows ${JSON.stringify(audit)}`);
    expect(audit).toHaveLength(1);
  });

  it("a user whose only salon was deleted can still sign in and make a new salon (the old slug is free once purged)", async () => {
    const o = await salon();
    expect((await del(o)).status).toBe(200);
    const li = await login(h, o.email);
    expect(li.status).toBe(200);
    expect(li.body.tenant).toBeNull();
    // While the old salon is only hidden its address stays reserved (so it can be restored).
    const clash = await call(h, "POST", "/tenants", { token: li.token, body: { businessName: "Second Go", slug: o.slug } });
    console.log(`[qa17b] new salon with the soft-deleted salon's slug: ${clash.status} ${clash.body?.error?.code ?? ""}`);
    expect(clash.status).not.toBe(201);
    const made = await call(h, "POST", "/tenants", { token: li.token, body: { businessName: "Second Go" } });
    expect([200, 201]).toContain(made.status);
    expect(made.body.tenant?.id).toBeTruthy();
    expect(made.body.tenant.id).not.toBe(o.tenantId);
    expect((await call(h, "GET", "/clients", { token: made.body.accessToken })).status).toBe(200);
    // After the purge the address can be used again, and the owner (still in the new salon) still signs in.
    expect((await data.purge(o.tenantId, new Date(Date.now() + 31 * DAY_MS))).purged).toBe(true);
    expect((await login(h, o.email)).status).toBe(200);
    const reuse = await call(h, "POST", "/tenants", { token: made.body.accessToken, body: { businessName: "Third Go", slug: o.slug } });
    expect([200, 201]).toContain(reuse.status);
    expect(reuse.body.tenant.slug).toBe(o.slug);
  });

  it("after the purge an owner with no other salon is deleted (login 401); one who belongs to another salon keeps signing in", async () => {
    const solo = await salon();
    const multi = await salon();
    const other = await salon();
    // multi is also a manager of another salon; solo only ever had its own.
    await q("INSERT INTO memberships (tenant_id, user_id, role) VALUES ($1, $2, 'manager') ON CONFLICT DO NOTHING", [other.tenantId, multi.userId]);
    expect((await del(solo)).status).toBe(200);
    expect((await del(multi)).status).toBe(200);
    // Before the purge both still sign in (the restore needs it).
    expect((await login(h, solo.email)).status).toBe(200);
    expect((await login(h, multi.email)).status).toBe(200);
    const later = new Date(Date.now() + 31 * DAY_MS);
    expect((await data.purge(solo.tenantId, later)).purged).toBe(true);
    expect((await data.purge(multi.tenantId, later)).purged).toBe(true);
    expect((await login(h, solo.email)).status).toBe(401);
    expect(await q("SELECT id FROM users WHERE id = $1", [solo.userId])).toEqual([]);
    const li = await login(h, multi.email);
    expect(li.status).toBe(200);
    expect((await q("SELECT tenant_id FROM memberships WHERE user_id = $1", [multi.userId])).map((m) => m.tenant_id)).toEqual([other.tenantId]);
  });
});

/* ===================================================================================================== backups */

describe("backups", () => {
  const quiet = () => undefined;
  const opts = (more: Partial<BackupOptions> = {}): BackupOptions => ({ databaseUrl: OWNER, store: storage, log: quiet, ...more });
  const SCRATCH = scratchName(DB);
  const scratchExists = async () => (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [SCRATCH])).rowCount === 1;
  const key1 = Buffer.alloc(32, 11).toString("base64");
  const key2 = Buffer.alloc(32, 12).toString("base64");
  const PREFIX = `private/backups/${DB.replace(/_/g, "-")}`;

  it("names a private scratch database for this suite's own database, never the live one", () => {
    expect(SCRATCH).toMatch(new RegExp(`^${DB}_rc_[0-9a-f]{8}$`));
    expect(SCRATCH).not.toBe(DB);
  });

  it("nightly against this suite's private database: dump, manifest, day index, retention, the restore test on its weekday, heartbeat", async () => {
    let beats = 0;
    const server = createServer((_q, res) => (beats++, res.end("ok")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const now = new Date("2027-05-02T07:30:00Z"); // a Sunday
      const b = backupEnvSchema.parse({ BACKUP_DATABASE_URL: OWNER, BACKUP_ENCRYPTION_KEY: key1, BACKUP_HEARTBEAT_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/hb` });
      const lines: string[] = [];
      const o = { ...backupOptions(b, storage, (m) => lines.push(m)), now: () => now };
      expect(await runBackupCommand("nightly", b, o, now)).toBe(true);
      expect(beats).toBe(1);
      const { manifest: m } = await fetchBackup(o, "2027-05-02");
      expect(m).toMatchObject({ database: DB, date: "2027-05-02", name: "2027-05-02t073000z", encrypted: true, key: `${PREFIX}/2027-05-02t073000z.dump` });
      expect(JSON.parse((await storage.read(`${PREFIX}/2027-05-02.index.json`))!.toString())).toEqual({ names: ["2027-05-02t073000z"] });
      expect(m.tables.tenants).toBe(Number((await q("SELECT count(*)::int AS n FROM tenants"))[0].n));
      expect(lines.join("\n")).toMatch(/restore check of .*: OK/);
      expect(await scratchExists()).toBe(false);
    } finally {
      server.close();
    }
  }, 240_000);

  it("two backups on one day are both kept (no overwrite); the date fetches the newest; a name fetches that one", async () => {
    const a = await dumpDatabase(opts({ now: () => new Date("2027-05-10T07:30:00Z") }));
    const b = await dumpDatabase(opts({ now: () => new Date("2027-05-10T15:05:09Z") }), { label: "predeploy-abc1234" });
    expect(a.key).not.toBe(b.key);
    expect(b.name).toBe("2027-05-10t150509z-predeploy-abc1234");
    expect(await storage.read(a.key)).not.toBeNull();
    expect((await fetchBackup(opts(), "2027-05-10")).manifest.name).toBe(b.name);
    expect((await fetchBackup(opts(), a.name)).manifest.sha256).toBe(a.sha256);
    await expect(dumpDatabase(opts(), { label: "../../Evil" })).rejects.toThrow(/bad label/);
  }, 120_000);

  it("one dump and one restore test at a time: a second one running in parallel is refused, the first succeeds", async () => {
    const now = () => new Date("2027-05-11T07:30:00Z");
    const two = await Promise.allSettled([dumpDatabase(opts({ now })), dumpDatabase(opts({ now }))]);
    const ok = two.filter((x) => x.status === "fulfilled");
    const no = two.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    console.log(`[qa17b] parallel dumps: ${ok.length} ok, ${no.length} refused${no[0] ? ` (${String(no[0].reason?.message)})` : ""}`);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    for (const r of no) expect(String(r.reason?.message)).toMatch(/another backup/);
    const m = (ok[0] as PromiseFulfilledResult<Manifest>).value;
    const rc = await Promise.allSettled([restoreCheck(opts(), { manifest: m }), restoreCheck(opts(), { manifest: m })]);
    const good = rc.filter((x) => x.status === "fulfilled") as PromiseFulfilledResult<{ ok: boolean }>[];
    const bad = rc.filter((x) => x.status === "rejected") as PromiseRejectedResult[];
    console.log(`[qa17b] parallel restore checks: ${good.length} ran, ${bad.length} refused`);
    expect(good.length).toBeGreaterThanOrEqual(1);
    for (const g of good) expect(g.value.ok).toBe(true);
    for (const r of bad) expect(String(r.reason?.message)).toMatch(/another restore test/);
    expect(await scratchExists()).toBe(false);
  }, 240_000);

  it("the restore check catches a table missing from the restore (even an empty one) and a count mismatch", async () => {
    const m = await dumpDatabase(opts({ now: () => new Date("2027-05-03T07:30:00Z") }));
    const r = await restoreCheck(opts(), { manifest: { ...m, tables: { ...m.tables, qa17_missing_table: 0, clients: m.tables.clients! - 1 } } });
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual(
      expect.arrayContaining([
        { table: "qa17_missing_table", expected: 0, restored: null },
        { table: "clients", expected: m.tables.clients! - 1, restored: m.tables.clients },
      ]),
    );
    expect(r.mismatches).toHaveLength(2);
    expect(await scratchExists()).toBe(false);
    const { clients: _drop, ...noClients } = m.tables;
    const r2 = await restoreCheck(opts(), { manifest: { ...m, tables: noClients } });
    console.log(`[qa17b] probe: a restored table the manifest doesn't list is ${r2.ok ? "NOT flagged" : "flagged"}`);
  }, 240_000);

  it("retention deletes only backups older than 30 days, and never other objects in the bucket (decoys, a poisoned index)", async () => {
    const now = new Date("2027-07-31T07:30:00Z");
    const ago = (n: number) => new Date(now.getTime() - n * DAY_MS).toISOString().slice(0, 10);
    const keepDays = [0, 1, 29, 30];
    const goneDays = [31, 45, 60];
    // Old-style (date-named) and new-style (timestamped, listed in the day's index) backups.
    const named = (d: number) => `${ago(d)}t073000z`;
    for (const d of [...keepDays, ...goneDays, 61, 90]) {
      for (const k of [backupKey(DB, ago(d)), manifestKey(DB, ago(d)), backupKey(DB, named(d)), manifestKey(DB, named(d))]) await put(k, `b ${d}`);
      await put(`${PREFIX}/${ago(d)}.index.json`, JSON.stringify({ names: [named(d)] }));
    }
    const decoys = [
      `${PREFIX}/notes.txt`,
      `${PREFIX}/${ago(45)}.dump.bak`,
      `${PREFIX}/${ago(45)}-manual.dump`,
      `${PREFIX}/${ago(45)}.sql`,
      `${PREFIX}/old/${ago(45)}.dump`,
      `${PREFIX}/${ago(10)}t000000z.dump`,
      `private/backups/salon-crm-other/${ago(45)}.dump`,
      `private/backups/salon-crm-other/${ago(45)}.json`,
      `private/tenants/00000000-0000-4000-8000-000000000001/${ago(45)}.dump`,
      `backups/${DB.replace(/_/g, "-")}/${ago(45)}.dump`,
      `tenants/00000000-0000-4000-8000-000000000001/logo-${ago(45)}.png`,
    ];
    for (const k of decoys) await put(k, "decoy");
    // A poisoned index on a pruned day: names that aren't backups of that day must never be deleted.
    await put(`${PREFIX}/${ago(46)}.index.json`, JSON.stringify({ names: ["../../tenants/00000000-0000-4000-8000-000000000001/logo", `${ago(10)}t000000z`, "notes", 42] }));
    const gone = await pruneBackups(opts({ now: () => now }));
    for (const g of gone) expect({ g, ok: g.startsWith(`${PREFIX}/`) && /\/\d{4}-\d{2}-\d{2}(t\d{6}z(-[a-z0-9-]+)?)?\.(dump|json)$/.test(g) }).toEqual({ g, ok: true });
    for (const d of keepDays) for (const k of [backupKey(DB, ago(d)), backupKey(DB, named(d)), manifestKey(DB, named(d))]) expect({ d, k, kept: (await storage.read(k)) !== null }).toEqual({ d, k, kept: true });
    for (const d of goneDays)
      for (const k of [backupKey(DB, ago(d)), manifestKey(DB, ago(d)), backupKey(DB, named(d)), manifestKey(DB, named(d)), `${PREFIX}/${ago(d)}.index.json`]) expect({ d, k, kept: (await storage.read(k)) !== null }).toEqual({ d, k, kept: false });
    for (const k of decoys) expect({ k, kept: (await storage.read(k))?.toString() }).toEqual({ k, kept: "decoy" });
    const old61 = (await storage.read(backupKey(DB, named(61)))) !== null;
    const old90 = (await storage.read(backupKey(DB, named(90)))) !== null;
    console.log(`[qa17b] probe: day-61 backup ${old61 ? "kept" : "deleted"}, day-90 backup ${old90 ? "kept" : "deleted"} by retention (only days 31-60 are looked at)`);
    await pruneBackups(opts({ now: () => now, retentionDays: 1 }));
    expect(await storage.read(backupKey(DB, named(0)))).not.toBeNull();
    expect(await storage.read(backupKey(DB, named(1)))).not.toBeNull();
    expect(await storage.read(backupKey(DB, named(29)))).toBeNull();
  });

  it("encryption: a wrong key fails clearly, a tampered file fails on the auth tag, every backup has its own IV, a plain backup is refused when a key is set", async () => {
    const date = "2027-05-04";
    const m = await dumpDatabase(opts({ encryptionKey: key1, now: () => new Date(`${date}T07:30:00Z`) }));
    const stored = (await storage.read(m.key))!;
    expect(stored.subarray(0, 8).toString("latin1")).toBe("SALONBK2");
    const wrong = await restoreCheck(opts({ encryptionKey: key2 }), { manifest: m }).then(
      () => null,
      (e: Error) => e.message,
    );
    console.log(`[qa17b] wrong key message: ${wrong}`);
    expect(wrong).toMatch(/authenticate|decrypt|key/i);
    expect(await scratchExists()).toBe(false);
    await expect(fetchBackup(opts({ encryptionKey: key2 }), date)).rejects.toThrow();
    await expect(fetchBackup(opts({ encryptionKey: Buffer.alloc(16).toString("base64") }), date)).rejects.toThrow(/32 bytes/);
    // Tampering past the checksum (the manifest rewritten too, as someone with bucket access could): the GCM tag fails.
    for (const [what, at] of [
      ["ciphertext", stored.length - 5],
      ["auth tag", 25],
      ["IV", 10],
      ["header", 3],
    ] as const) {
      const bad = Buffer.from(stored);
      bad[at] = bad[at]! ^ 0x01;
      await put(m.key, bad);
      await put(manifestKey(DB, m.name!), JSON.stringify({ ...m, sha256: createHash("sha256").update(bad).digest("hex") }));
      const err = await fetchBackup(opts({ encryptionKey: key1 }), date).then(
        () => null,
        (e: Error) => e.message,
      );
      expect({ what, err }).toEqual({ what, err: expect.stringMatching(/authenticate|not an encrypted backup/i) });
    }
    expect(() => decrypt(stored.subarray(0, 30), key1)).toThrow(/not an encrypted backup/);
    await put(m.key, stored);
    await put(manifestKey(DB, m.name!), JSON.stringify(m));
    expect((await fetchBackup(opts({ encryptionKey: key1 }), date)).dump.subarray(0, 5).toString("latin1")).toBe("PGDMP");
    const m3 = await dumpDatabase(opts({ encryptionKey: key1, now: () => new Date("2027-05-05T07:30:00Z") }));
    expect((await storage.read(m3.key))!.subarray(8, 20).equals(stored.subarray(8, 20))).toBe(false);
    const e1 = encrypt(Buffer.from("same"), key1);
    const e2 = encrypt(Buffer.from("same"), key1);
    expect(e1.subarray(8, 20).equals(e2.subarray(8, 20))).toBe(false);
    // A plain backup in the bucket while a key is set was not made by this system: refused.
    const plain = await dumpDatabase(opts({ now: () => new Date("2027-05-05T09:00:00Z") }));
    await expect(fetchBackup(opts({ encryptionKey: key1 }), plain.name)).rejects.toThrow(/not encrypted but BACKUP_ENCRYPTION_KEY is set/);
  }, 240_000);

  it("fetch: a date with no backup, an unfinished one (dump without manifest), a manifest whose dump is gone, bad names", async () => {
    await expect(fetchBackup(opts(), "2019-01-01")).rejects.toThrow(/no finished backup for 2019-01-01/);
    await put(backupKey(DB, "2019-01-02"), "PGDMP half written");
    await put(backupKey(DB, "2019-01-02t010101z"), "PGDMP half written");
    await put(`${PREFIX}/2019-01-02.index.json`, JSON.stringify({ names: ["2019-01-02t010101z"] }));
    await expect(fetchBackup(opts(), "2019-01-02")).rejects.toThrow(/no finished backup for 2019-01-02/);
    await expect(fetchBackup(opts(), "2019-01-02t010101z")).rejects.toThrow(/no finished backup for 2019-01-02t010101z/);
    const m = await dumpDatabase(opts({ now: () => new Date("2019-01-03T07:30:00Z") }));
    await storage.delete(m.key);
    await expect(fetchBackup(opts(), "2019-01-03")).rejects.toThrow(/is missing/);
    for (const bad of ["../2019-01-03", "2019-1-3", "2019-01-03; rm -rf /", "2019-01-03t073000z-../../x", "2019-01-03T073000Z"]) {
      const e = await fetchBackup(opts(), bad).then(
        () => "no error",
        (x: Error) => x.message,
      );
      expect({ bad, e }).toEqual({ bad, e: expect.stringMatching(/YYYY-MM-DD/) });
    }
    await expect(fetchBackup(opts(), "2019-02-30")).rejects.toThrow(/no finished backup/);
    await expect(fetchBackup(opts({ now: () => new Date("2031-01-01T00:00:00Z") }))).rejects.toThrow(/no finished backup in the last 8 days/);
  }, 120_000);

  it("the CLI (built dist): an unknown command exits 2; fetch of a missing date exits 1 with the reason on stderr and nothing on stdout", async () => {
    const env = {
      ...process.env,
      NODE_ENV: "test",
      DATABASE_URL: process.env.TEST_DATABASE_URL!,
      REDIS_URL: h.env.REDIS_URL,
      JWT_ACCESS_SECRET: "x".repeat(40),
      REFRESH_TOKEN_PEPPER: "y".repeat(40),
      ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
      MAIL_TRANSPORT: "capture",
      STORAGE_LOCAL_DIR: dir,
      BACKUP_DATABASE_URL: OWNER,
      SENTRY_DSN: "",
    };
    const run = (args: string[]) =>
      new Promise<{ code: number | null; out: string; err: string }>((res) => {
        const c = spawn(process.execPath, [join(REPO, "apps/api/dist/ops/backup-cli.js"), ...args], { env, cwd: join(REPO, "apps/api") });
        let out = "";
        let err = "";
        c.stdout.on("data", (b) => (out += b));
        c.stderr.on("data", (b) => (err += b));
        c.on("close", (code) => res({ code, out, err }));
      });
    expect((await run(["bogus"])).code).toBe(2);
    const miss = await run(["fetch", "2018-06-01"]);
    expect(miss.code).toBe(1);
    expect(miss.err).toMatch(/no finished backup for 2018-06-01/);
    expect(miss.out).toBe("");
  }, 60_000);

  it("the scratch database is always dropped: pg_restore failing, a leftover scratch with a live connection, pg_restore not found", async () => {
    const base = await dumpDatabase(opts({ now: () => new Date("2027-05-06T07:30:00Z") }));
    const junk = Buffer.from("this is not a pg_dump archive");
    await put(base.key, junk);
    const m = { ...base, bytes: junk.length, sha256: createHash("sha256").update(junk).digest("hex") };
    await expect(restoreCheck(opts(), { manifest: m })).rejects.toThrow(/pg_restore/);
    expect(await scratchExists()).toBe(false);

    const good = await dumpDatabase(opts({ now: () => new Date("2027-05-07T07:30:00Z") }));
    await admin.query(`CREATE DATABASE "${SCRATCH}"`);
    const u = new URL(OWNER);
    u.pathname = `/${SCRATCH}`;
    const squatter = new pg.Client({ connectionString: u.toString() });
    squatter.on("error", () => undefined);
    await squatter.connect();
    await squatter.query("CREATE TABLE leftover (x int)");
    const r = await restoreCheck(opts(), { manifest: good });
    expect(r.ok).toBe(true);
    expect(await scratchExists()).toBe(false);
    await squatter.end().catch(() => undefined);

    await expect(restoreCheck(opts({ pgBin: "/nonexistent/pg/bin" }), { manifest: good })).rejects.toThrow(/ENOENT/);
    expect(await scratchExists()).toBe(false);
  }, 240_000);

  it("nightly: a failed restore test exits non-zero and skips the heartbeat; a dead heartbeat URL doesn't fail a good night", async () => {
    let beats = 0;
    const server = createServer((_q, res) => (beats++, res.end("ok")));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    // A store that hands back manifests claiming one more tenant than the dump holds.
    const lying: BackupStore = {
      upload: (i) => storage.upload(i),
      delete: (k) => storage.delete(k),
      read: async (k) => {
        const b = await storage.read(k);
        if (!b || !k.endsWith(".json") || k.endsWith(".index.json")) return b;
        const mm = JSON.parse(b.toString());
        if (mm.tables) mm.tables.tenants += 1;
        return Buffer.from(JSON.stringify(mm));
      },
    };
    const now = new Date("2027-05-09T07:30:00Z"); // Sunday
    const errSpy = jest.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      const b = backupEnvSchema.parse({ BACKUP_DATABASE_URL: OWNER, BACKUP_HEARTBEAT_URL: `http://127.0.0.1:${port}/hb` });
      expect(await runBackupCommand("nightly", b, { ...backupOptions(b, storage, quiet), store: lying, now: () => now }, now)).toBe(false);
      expect(beats).toBe(0);
      expect(errSpy.mock.calls.map((c) => String(c[0])).join("\n")).toMatch(/restore check failed: tenants/);
      expect(await scratchExists()).toBe(false);
      await new Promise((r) => server.close(r));
      expect(await runBackupCommand("dump", b, { ...backupOptions(b, storage, quiet), now: () => now }, now)).toBe(true);
    } finally {
      errSpy.mockRestore();
      server.close();
    }
  }, 240_000);
});

/* ===================================================================================================== metrics */

describe("metrics: route templates only, hidden from outside", () => {
  it("labels id-bearing requests by their route template; no id, slug, token, email or query ever appears", async () => {
    const o = await salon();
    const cid = await aClient(o.tenantId);
    const marker = `qa17bmarker${Date.now()}`;
    const reqs: Array<[string, string]> = [
      ["GET", `/public/${o.slug}`],
      ["GET", `/public/${o.slug}/availability?serviceIds=${randomUUID()}&date=2030-01-01&email=leak.${marker}@x.test`],
      ["GET", `/public/bookings/REF${marker}?token=tok${marker}`],
      ["GET", `/clients/${cid}`],
      ["GET", `/consent-signatures/${randomUUID()}?sig=sig${marker}&exp=1`],
      ["GET", `/tenant/exports/${randomUUID()}/download`],
      ["POST", `/me/tenants/${randomUUID()}/restore`],
      ["GET", `/${marker}/nowhere/${randomUUID()}`],
      ["GET", `/invitations/${marker}abcdef0123456789`],
    ];
    for (const [m, u] of reqs) await call(h, m as "GET", u, { token: m === "GET" && u.startsWith("/clients") ? o.token : undefined });
    const r = await h.app.inject({ method: "GET", url: "/api/v1/metrics" });
    expect(r.statusCode).toBe(200);
    const body = r.body;
    for (const bad of [o.slug, cid, o.tenantId, marker, "leak.", "@x.test", "?"]) expect({ bad, lines: body.split("\n").filter((l) => l.includes("route=") && l.includes(bad)) }).toEqual({ bad, lines: [] });
    const routes = new Set([...body.matchAll(/route="([^"]*)"/g)].map((x) => x[1]!));
    for (const rt of routes) {
      expect(rt).toMatch(/^(unmatched|\/[A-Za-z0-9_/:.*-]*)$/);
      expect(rt).not.toMatch(/[0-9a-f]{8}-[0-9a-f]{4}-/i);
    }
    expect([...routes]).toEqual(expect.arrayContaining(["/api/v1/public/:slug", "/api/v1/clients/:id", "unmatched"]));
  });

  it("probe: which spellings of the metrics path the API itself answers (Caddy's matcher must cover each)", async () => {
    const variants = [
      "/api/v1/metrics",
      "/api/v1/metrics?x=1",
      "/api/v1/metrics/",
      "//api/v1/metrics",
      "/api//v1/metrics",
      "/API/V1/METRICS",
      "/api/v1/Metrics",
      "/api/v1/%6detrics",
      "/api/v1/metrics%2F",
      "/api/v1/./metrics",
      "/api/v1/x/../metrics",
      "/api/v1/metrics;x=1",
      "/api/v1/metrics#x",
      "/api/metrics",
      "/metrics",
    ];
    const served: string[] = [];
    for (const v of variants) {
      const r = await h.app.inject({ method: "GET", url: v });
      if (r.statusCode === 200 && r.body.includes("http_request_duration_seconds")) served.push(v);
    }
    console.log(`[qa17b] API serves metrics at: ${served.join("  ")}`);
    // Caddy's `path /api/v1/metrics` matches the exact path (query ignored), case-insensitively, after cleaning and
    // unescaping (Caddy docs; NOT verified here: no Caddy on this machine). Anything else the API serves would leak.
    const caddyCovers = new Set(["/api/v1/metrics", "/api/v1/metrics?x=1", "/api/v1/metrics#x", "/api/v1/%6detrics", "/API/V1/METRICS", "/api/v1/Metrics", "//api/v1/metrics", "/api//v1/metrics", "/api/v1/./metrics", "/api/v1/x/../metrics"]);
    expect(served.filter((v) => !caddyCovers.has(v))).toEqual([]);
    for (const v of ["/api/v1/metrics", "/api/v1/metrics?x=1"]) expect(served).toContain(v);
  });

  it("Caddyfile.prod: every site that reaches api or voice answers 404 for /api/v1/metrics before proxying; nothing else reaches them (static check)", () => {
    const text = readFileSync(join(REPO, "infra/Caddyfile.prod"), "utf8").replace(/#[^\n]*/g, "");
    // Top-level site blocks: a line at column 0 ending in "{" that isn't a global options or snippet block.
    const blocks: Array<{ name: string; body: string }> = [];
    const lines = text.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const m = /^(\S.*?)\s+\{\s*$/.exec(lines[i]!) ?? /^(\{)\s*$/.exec(lines[i]!);
      if (!m) continue;
      let depth = 1;
      const body: string[] = [];
      for (i = i + 1; i < lines.length && depth > 0; i++) {
        depth += (lines[i]!.match(/\{/g) ?? []).length - (lines[i]!.match(/\}/g) ?? []).length;
        if (depth > 0) body.push(lines[i]!);
      }
      i--;
      blocks.push({ name: m[1]!.trim(), body: body.join("\n") });
    }
    const sites = blocks.filter((b) => !b.name.startsWith("(") && b.name !== "{");
    expect(sites.map((s) => s.name)).toEqual(["app.{$DOMAIN}", "api.{$DOMAIN}", "voice.{$DOMAIN}", "book.{$DOMAIN}", "https://"]);
    const report: string[] = [];
    for (const s of sites) {
      const upstreams = [...s.body.matchAll(/reverse_proxy\s+(\S+)/g)].map((x) => x[1]!);
      const toApp = upstreams.filter((u) => /^(api|voice|worker)(:|$)/.test(u));
      if (!toApp.length) {
        expect({ site: s.name, upstreams }).toEqual({ site: s.name, upstreams: [expect.stringMatching(/^(web|booking):80$/)] });
        report.push(`${s.name} -> ${upstreams.join(",")} (static, no app routes)`);
        continue;
      }
      // A named matcher whose path list includes /api/v1/metrics exactly, answered with 404.
      const matchers = [...s.body.matchAll(/@(\w+)\s+path\s+([^\n]+)/g)].filter((x) => x[2]!.split(/\s+/).includes("/api/v1/metrics")).map((x) => x[1]!);
      expect({ site: s.name, matchers: matchers.length > 0 }).toEqual({ site: s.name, matchers: true });
      const responds = matchers.filter((mm) => new RegExp(`respond\\s+@${mm}\\s+404`).test(s.body));
      expect({ site: s.name, respond404: responds.length > 0 }).toEqual({ site: s.name, respond404: true });
      expect(s.body).not.toMatch(/handle_path|rewrite|uri\s+strip_prefix/);
      report.push(`${s.name} -> ${toApp.join(",")} (metrics 404 via @${responds[0]})`);
    }
    // The worker (4200) is never proxied, and no site proxies to the app ports except the two above.
    expect(text).not.toMatch(/worker:4200/);
    console.log(`[qa17b] Caddyfile.prod sites: ${report.join(" | ")} -- static check only, unverifiable without Caddy (caddy validate/adapt not run)`);
  });

  it("docker-compose.prod.yml publishes no app port: only Caddy is public, monitoring binds 127.0.0.1", () => {
    const y = readFileSync(join(REPO, "infra/docker-compose.prod.yml"), "utf8");
    const ports = [...y.matchAll(/ports:\s*\[([^\]]*)\]/g)].map((m) => m[1]!);
    for (const p of ports) {
      const list = p.split(",").map((x) => x.trim().replace(/"/g, ""));
      const public_ = list.filter((x) => !x.startsWith("127.0.0.1:"));
      expect(public_.every((x) => /^(80:80|443:443|443:443\/udp)$/.test(x))).toBe(true);
    }
    expect(y).not.toMatch(/["\s](0\.0\.0\.0:)?(4000|4100|4200):\d+/);
  });
});

/* ================================================================================================== smoke test */

describe("infra/smoke-test.sh against a private local API", () => {
  let api: string;
  const servers: Server[] = [];
  const RESERVED = [4000, 4010, 4100, 4173, 4174];
  const listen = async (s: Server) => {
    servers.push(s);
    await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
    const port = (s.address() as AddressInfo).port;
    expect(RESERVED).not.toContain(port);
    return `http://127.0.0.1:${port}`;
  };
  const spa = () => createServer((_q, res) => (res.writeHead(200, { "content-type": "text/html" }), res.end('<!doctype html><div id="root"></div>')));
  /** Plays Caddy's api site: /api/v1/metrics and /api/v1/internal/* answer 404, the rest goes to the API. */
  const caddyLike = (target: string) =>
    createServer((req, res) => {
      const path = (req.url ?? "/").split("?")[0]!;
      if (path === "/api/v1/metrics" || path.startsWith("/api/v1/internal/")) return void (res.writeHead(404), res.end());
      const t = new URL(target);
      const p = httpRequest({ host: t.hostname, port: t.port, path: req.url, method: req.method, headers: req.headers }, (r) => (res.writeHead(r.statusCode ?? 502, r.headers), r.pipe(res)));
      p.on("error", () => (res.writeHead(502), res.end()));
      req.pipe(p);
    });
  const smoke = (env: Record<string, string>) =>
    new Promise<{ code: number | null; out: string }>((res) => {
      const c = spawn("bash", [join(REPO, "infra/smoke-test.sh")], { env: { PATH: process.env.PATH!, HOME: process.env.HOME!, SMOKE_TRIES: "1", SMOKE_WAIT_S: "0", ...env } });
      let out = "";
      c.stdout.on("data", (b) => (out += b));
      c.stderr.on("data", (b) => (out += b));
      c.on("close", (code) => res({ code, out }));
    });

  beforeAll(async () => {
    await h.app.listen(0, "127.0.0.1");
    const port = (h.app.getHttpServer().address() as AddressInfo).port;
    expect(RESERVED).not.toContain(port);
    api = `http://127.0.0.1:${port}`;
  });
  afterAll(async () => {
    for (const s of servers) await new Promise((r) => s.close(r));
  });

  it("dry run: passes against the API behind a Caddy-like proxy (metrics hidden), with the dashboard and booking site up", async () => {
    const proxy = await listen(caddyLike(api));
    const web = await listen(spa());
    const book = await listen(spa());
    const r = await smoke({ API_URL: proxy, WEB_URL: web, BOOKING_URL: book, VOICE_URL: "", SMOKE_SLUG: DEMO.glow.slug, SMOKE_EXPECT_METRICS_404: "1" });
    console.log(`[qa17b] smoke (pass case):\n${r.out}`);
    expect(r.out).not.toMatch(/^FAIL/m);
    expect(r.out).toMatch(/PASS {2}metrics not public \(404\)/);
    expect(r.out).toMatch(/PASS {2}availability for tomorrow/);
    expect(r.out).toMatch(/Smoke test: 7 passed, 0 failed/);
    expect(r.code).toBe(0);
  }, 120_000);

  it("negative: metrics reachable from outside, an unknown salon, a dead API, and missing settings all fail", async () => {
    const web = await listen(spa());
    const book = await listen(spa());
    const open = await smoke({ API_URL: api, WEB_URL: web, BOOKING_URL: book, VOICE_URL: "", SMOKE_SLUG: DEMO.glow.slug, SMOKE_EXPECT_METRICS_404: "1" });
    expect(open.code).toBe(1);
    expect(open.out).toMatch(/FAIL {2}metrics not public: .* answered 200/);

    const proxy = await listen(caddyLike(api));
    const nosalon = await smoke({ API_URL: proxy, WEB_URL: web, BOOKING_URL: book, VOICE_URL: "", SMOKE_SLUG: "no-such-salon-qa17b" });
    expect(nosalon.code).toBe(1);
    expect(nosalon.out).toMatch(/FAIL {2}salon's booking data/);

    const deadSrv = createServer();
    const dead = await listen(deadSrv);
    await new Promise((r) => deadSrv.close(r));
    servers.splice(servers.indexOf(deadSrv), 1);
    const down = await smoke({ API_URL: dead, WEB_URL: web, BOOKING_URL: book, VOICE_URL: "" });
    expect(down.code).toBe(1);
    expect(down.out).toMatch(/FAIL {2}api alive: .* answered 000/);
    expect(down.out).toMatch(/FAIL {2}api ready/);

    const none = await smoke({});
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/Set DOMAIN, or API_URL, WEB_URL and BOOKING_URL/);
  }, 120_000);
});
