// Phase 17 (Dev B): the nightly backup and the weekly restore test (src/ops/backup.ts), against this suite's own
// database (as its owner, which sees every row) and the local storage driver. The restore goes into a scratch database
// named after the suite's database (<db>_restore_check), dropped again at the end.
import { createServer } from "node:http";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { assertBackupSafe, backupEnvSchema, backupOptions, openStorage, runBackupCommand } from "../src/ops/backup-cli";
import { assertProductionStorage } from "../src/env";
import { backupKey, backupName, databaseOf, decrypt, dumpDatabase, encrypt, fetchBackup, indexKey, latestManifest, manifestKey, pgEnv, pruneBackups, restoreCheck, scratchName, type BackupOptions } from "../src/ops/backup";
import type { StorageProvider } from "../src/modules/storage/storage.provider";
import { testEnv } from "./support";

const OWNER = process.env.TEST_OWNER_URL!;
const DB = databaseOf(OWNER);
const dir = mkdtempSync(join(tmpdir(), "salon-backup-"));
let storage: StorageProvider;
let close: () => Promise<void>;
let admin: pg.Client;
const quiet = () => undefined;
const opts = (more: Partial<BackupOptions> = {}): BackupOptions => ({ databaseUrl: OWNER, store: storage, log: quiet, ...more });

beforeAll(async () => {
  ({ storage, close } = await openStorage(testEnv({ STORAGE_LOCAL_DIR: dir })));
  const u = new URL(OWNER);
  u.pathname = "/postgres";
  admin = new pg.Client({ connectionString: u.toString() });
  await admin.connect();
});
afterAll(async () => {
  await close();
  await admin.end();
  rmSync(dir, { recursive: true, force: true });
});

const scratchExists = async () => (await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [scratchName(DB)])).rowCount === 1;

describe("database backup", () => {
  it("dumps the database to private storage with a manifest of every table's rows, and the restore test matches them", async () => {
    const m = await dumpDatabase(opts());
    expect(m.key).toBe(backupKey(DB, m.name!));
    expect(m.name).toMatch(new RegExp(`^${m.date}t\\d{6}z$`));
    expect(m.key.startsWith("private/backups/")).toBe(true);
    expect(m.encrypted).toBe(false);
    const dump = await storage.read(m.key);
    expect(dump!.subarray(0, 5).toString("latin1")).toBe("PGDMP"); // pg_dump's custom format
    expect(JSON.parse((await storage.read(manifestKey(DB, m.name!)))!.toString())).toEqual(m);
    // Counted past row-level security: the seeded salons are all there.
    expect(m.tables.tenants).toBeGreaterThanOrEqual(2);
    expect(m.tables.clients).toBeGreaterThan(0);
    expect(Object.keys(m.tables).length).toBeGreaterThan(50);

    const r = await restoreCheck(opts());
    expect(r).toMatchObject({ ok: true, date: m.date, database: DB, scratch: scratchName(DB), mismatches: [] });
    expect(r.tables).toBe(Object.keys(m.tables).length);
    expect(await scratchExists()).toBe(false);
  }, 120_000);

  it("takes the counts and the dump from one snapshot, so rows written during the dump never make the test fail", async () => {
    const writer = new pg.Client({ connectionString: OWNER });
    await writer.connect();
    let writing = true;
    let written = 0;
    const loop = (async () => {
      while (writing) {
        await writer.query("INSERT INTO audit_logs (action, entity) VALUES ('backup.test', 'test')");
        written++;
      }
    })();
    try {
      const m = await dumpDatabase(opts());
      writing = false;
      await loop;
      expect(written).toBeGreaterThan(0);
      const r = await restoreCheck(opts({}), { manifest: m });
      expect(r.ok).toBe(true);
    } finally {
      writing = false;
      await loop.catch(() => undefined);
      await writer.end();
    }
  }, 120_000);

  it("encrypts the dump when a key is set; the restore test needs the same key", async () => {
    const key = Buffer.alloc(32, 3).toString("base64");
    const m = await dumpDatabase(opts({ encryptionKey: key }));
    expect(m.encrypted).toBe(true);
    const stored = readFileSync(join(dir, m.key));
    expect(stored.subarray(0, 8).toString("latin1")).toBe("SALONBK2");
    expect(stored.includes(Buffer.from("PGDMP"))).toBe(false);
    expect((await restoreCheck(opts({ encryptionKey: key }))).ok).toBe(true);
    await expect(restoreCheck(opts({ encryptionKey: Buffer.alloc(32, 4).toString("base64") }))).rejects.toThrow();
    expect(await scratchExists()).toBe(false);
  }, 120_000);

  it("fetch: hands back a backup as a plain pg_dump file (checked and decrypted) for a real restore", async () => {
    const key = Buffer.alloc(32, 5).toString("base64");
    const m = await dumpDatabase(opts({ encryptionKey: key }));
    const latest = await fetchBackup(opts({ encryptionKey: key }));
    expect(latest.manifest.sha256).toBe(m.sha256);
    expect(latest.dump.subarray(0, 5).toString("latin1")).toBe("PGDMP");
    expect((await fetchBackup(opts({ encryptionKey: key }), m.date)).dump.equals(latest.dump)).toBe(true);
    await expect(fetchBackup(opts({ encryptionKey: key }), "2001-01-01")).rejects.toThrow(/no finished backup for 2001-01-01/);
    await expect(fetchBackup(opts({ encryptionKey: key }), "yesterday")).rejects.toThrow(/YYYY-MM-DD/);
    expect((await fetchBackup(opts({ encryptionKey: key }), m.name)).manifest.sha256).toBe(m.sha256);
    await expect(fetchBackup(opts())).rejects.toThrow(/is encrypted: set BACKUP_ENCRYPTION_KEY/);
  }, 120_000);

  it("fails the restore test on a damaged file or on rows that don't match", async () => {
    const m = await dumpDatabase(opts());
    const good = (await storage.read(m.key))!;
    const bad = Buffer.from(good);
    bad.writeUInt8(bad.readUInt8(bad.length - 10) ^ 0xff, bad.length - 10);
    await storage.upload({ key: m.key, body: bad, contentType: "application/octet-stream", contentLength: bad.length });
    await expect(restoreCheck(opts())).rejects.toThrow(/does not match its checksum/);
    await storage.upload({ key: m.key, body: good, contentType: "application/octet-stream", contentLength: good.length });

    const r = await restoreCheck(opts(), { manifest: { ...m, tables: { ...m.tables, tenants: m.tables.tenants! + 1, no_such_table: 1 } } });
    expect(r.ok).toBe(false);
    expect(r.mismatches).toEqual(
      expect.arrayContaining([
        { table: "tenants", expected: m.tables.tenants! + 1, restored: m.tables.tenants },
        { table: "no_such_table", expected: 1, restored: null },
      ]),
    );
    expect(await scratchExists()).toBe(false);
    // QA: a restored table the manifest doesn't list is flagged too.
    const { clients: _c, ...noClients } = m.tables;
    const r2 = await restoreCheck(opts(), { manifest: { ...m, tables: noClients } });
    expect(r2.ok).toBe(false);
    expect(r2.mismatches).toEqual([{ table: "clients", expected: null, restored: m.tables.clients }]);
  }, 120_000);

  it("keeps 30 days: older backups (and the 30 days before them, for missed nights) are deleted", async () => {
    const now = new Date("2027-03-31T07:30:00Z");
    const at = (d: string) => [backupKey(DB, d), manifestKey(DB, d)];
    const put = async (k: string) => storage.upload({ key: k, body: Buffer.from("x"), contentType: "text/plain", contentLength: 1 });
    for (const d of ["2027-03-01", "2027-02-28", "2027-02-27", "2027-01-30"]) for (const k of at(d)) await put(k);
    const gone = await pruneBackups(opts({ now: () => now }));
    expect(gone).toHaveLength(60);
    expect(await storage.read(backupKey(DB, "2027-03-01"))).not.toBeNull(); // 30 days back: kept
    for (const d of ["2027-02-28", "2027-02-27", "2027-01-30"]) for (const k of at(d)) expect(await storage.read(k)).toBeNull();
  });

  it("nightly: dump and retention every night, the restore test on the chosen weekday, then the heartbeat", async () => {
    let beats = 0;
    const server = createServer((_req, res) => {
      beats++;
      res.end("ok");
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as { port: number }).port;
    try {
      const b = backupEnvSchema.parse({ BACKUP_DATABASE_URL: OWNER, BACKUP_RESTORE_CHECK_DAY: "3", BACKUP_HEARTBEAT_URL: `http://127.0.0.1:${port}/beat` });
      const lines: string[] = [];
      const o = backupOptions(b, storage, (m) => lines.push(m));
      expect(await runBackupCommand("nightly", b, o, new Date("2027-03-30T07:30:00Z"))).toBe(true); // a Tuesday: no restore test
      expect(beats).toBe(1);
      expect(lines.some((l) => l.includes("restore check"))).toBe(false);
      expect(await runBackupCommand("nightly", b, o, new Date("2027-03-31T07:30:00Z"))).toBe(true); // a Wednesday (3)
      expect(beats).toBe(2);
      expect(lines.filter((l) => l.includes("restore check")).join()).toMatch(/OK/);
    } finally {
      server.close();
    }
  }, 180_000);

  it("review fix: each backup has its own timestamped key (optionally labelled), a day's index lists them, the newest wins, and retention removes them", async () => {
    const t1 = new Date("2027-04-10T07:30:00Z");
    const t2 = new Date("2027-04-10T15:04:05Z");
    expect(backupName(t2, "predeploy-abc1234")).toBe("2027-04-10t150405z-predeploy-abc1234");
    expect(() => backupName(t2, "Bad Label!")).toThrow(/bad label/);
    const a = await dumpDatabase(opts({ now: () => t1 }));
    const b = await dumpDatabase(opts({ now: () => t2 }), { label: "predeploy-abc1234" });
    expect(a.key).toBe(`private/backups/${DB.replace(/_/g, "-")}/2027-04-10t073000z.dump`);
    expect(b).toMatchObject({ name: "2027-04-10t150405z-predeploy-abc1234", label: "predeploy-abc1234" });
    expect(JSON.parse((await storage.read(indexKey(DB, "2027-04-10")))!.toString())).toEqual({ names: [a.name, b.name] });
    expect((await latestManifest(opts({ now: () => new Date("2027-04-11T07:00:00Z") })))!.name).toBe(b.name);
    expect((await fetchBackup(opts(), "2027-04-10")).manifest.name).toBe(b.name);
    expect((await fetchBackup(opts(), a.name)).manifest.name).toBe(a.name);
    // 31 days later both go, with the index.
    await pruneBackups(opts({ now: () => new Date("2027-05-11T07:30:00Z") }));
    for (const k of [a.key, b.key, manifestKey(DB, a.name!), manifestKey(DB, b.name!), indexKey(DB, "2027-04-10")]) expect({ k, left: (await storage.read(k)) !== null }).toEqual({ k, left: false });
  }, 120_000);

  it("review fix: one dump at a time (advisory lock), and a database with no tables is never saved", async () => {
    const holder = new pg.Client({ connectionString: OWNER });
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`salon-backup:${DB}`]);
      await expect(dumpDatabase(opts())).rejects.toThrow(/another backup of .* is running/);
    } finally {
      await holder.end();
    }
    const empty = `${DB}_empty`.slice(0, 63);
    await admin.query(`DROP DATABASE IF EXISTS "${empty}"`);
    await admin.query(`CREATE DATABASE "${empty}"`);
    try {
      const u = new URL(OWNER);
      u.pathname = `/${empty}`;
      await expect(dumpDatabase(opts({ databaseUrl: u.toString() }))).rejects.toThrow(/has no tables/);
    } finally {
      await admin.query(`DROP DATABASE IF EXISTS "${empty}" WITH (FORCE)`);
    }
  }, 120_000);

  it("review fix: encryption authenticates its header and a full 16-byte tag; with a key set a plain backup is refused", async () => {
    const key = Buffer.alloc(32, 6).toString("base64");
    const sealed = encrypt(Buffer.from("PGDMP salon data"), key);
    expect(decrypt(sealed, key).toString()).toBe("PGDMP salon data");
    expect(() => decrypt(sealed, Buffer.alloc(32, 9).toString("base64"))).toThrow(/wrong BACKUP_ENCRYPTION_KEY or corrupted backup/);
    expect(() => decrypt(Buffer.concat([sealed.subarray(0, 20), sealed.subarray(21)]), key)).toThrow(); // a byte of the tag gone
    const oldHeader = Buffer.from(sealed);
    oldHeader.write("SALONBK1", 0, "latin1");
    expect(() => decrypt(oldHeader, key)).toThrow(/not an encrypted backup/);
    const plain = await dumpDatabase(opts());
    await expect(fetchBackup(opts({ encryptionKey: key }), plain.name)).rejects.toThrow(/not encrypted but BACKUP_ENCRYPTION_KEY is set/);
    await expect(restoreCheck(opts({ encryptionKey: key }), { manifest: plain })).rejects.toThrow(/not encrypted/);
  }, 120_000);

  it("review fix: the scratch database has a name only the restore test makes, never the live one, and one restore test runs at a time", async () => {
    const long = "salon_crm_" + "x".repeat(60);
    for (const db of [DB, "salon_crm", long.slice(0, 63)]) {
      const s = scratchName(db);
      expect(s.length).toBeLessThanOrEqual(63);
      expect(s).not.toBe(db);
      expect(s).toMatch(/_rc_[0-9a-f]{8}$/);
    }
    expect(scratchName("salon_crm")).not.toBe(scratchName("salon_crm_test"));
    const m = await dumpDatabase(opts());
    const u = new URL(OWNER);
    u.pathname = "/postgres";
    const holder = new pg.Client({ connectionString: u.toString() });
    await holder.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [`salon-restore-check:${scratchName(DB)}`]);
      await expect(restoreCheck(opts(), { manifest: m })).rejects.toThrow(/another restore test/);
    } finally {
      await holder.end();
    }
    expect((await restoreCheck(opts(), { manifest: m })).ok).toBe(true);
  }, 120_000);

  it("review fix: production refuses local storage and unencrypted backups", () => {
    const b = backupEnvSchema.parse({ BACKUP_DATABASE_URL: OWNER });
    expect(() => assertBackupSafe({ NODE_ENV: "production", STORAGE_DRIVER: "local" }, b)).toThrow(/STORAGE_DRIVER=local/);
    expect(() => assertBackupSafe({ NODE_ENV: "production", STORAGE_DRIVER: "s3" }, b)).toThrow(/BACKUP_ENCRYPTION_KEY is required/);
    expect(() => assertBackupSafe({ NODE_ENV: "production", STORAGE_DRIVER: "s3" }, { ...b, BACKUP_ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") })).not.toThrow();
    expect(() => assertBackupSafe({ NODE_ENV: "development", STORAGE_DRIVER: "local" }, b)).not.toThrow();
    expect(() => assertProductionStorage({ NODE_ENV: "production" })).toThrow(/not allowed in production/);
    expect(() => assertProductionStorage({ NODE_ENV: "production", STORAGE_DRIVER: "r2" })).not.toThrow();
  });

  it("needs the owner's URL, and keeps the password off pg_dump's command line", () => {
    expect(() => backupOptions(backupEnvSchema.parse({}), storage)).toThrow(/BACKUP_DATABASE_URL/);
    expect(backupOptions(backupEnvSchema.parse({ DATABASE_OWNER_URL: OWNER }), storage).databaseUrl).toBe(OWNER);
    expect(pgEnv("postgresql://salon:p%40ss@db.internal:6543/salon_crm?sslmode=require")).toEqual({
      PGHOST: "db.internal",
      PGPORT: "6543",
      PGDATABASE: "salon_crm",
      PGUSER: "salon",
      PGPASSWORD: "p@ss",
      PGSSLMODE: "require",
    });
    expect(() => backupEnvSchema.parse({ BACKUP_ENCRYPTION_KEY: "short" })).toThrow(/32 bytes/);
  });
});
