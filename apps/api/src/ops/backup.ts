// Phase 17 (Dev B): nightly database backup to object storage and the weekly restore test (PLAN.md §9 job `backup`:
// "Nightly pg_dump → storage (30-day retention) + weekly restore test"). The dump goes to the private side of the same
// S3-compatible storage as the salons' files, in Canada (review log #80), through the StorageProvider interface, so it
// follows STORAGE_DRIVER (local folder in dev and tests). Run by infra/backup.cron through `node dist/ops/backup-cli.js`.
//
// Keys (review fix D33): one backup per run, named by its UTC time, `<YYYY-MM-DD>t<HHMMSS>z[-<label>]` (lower case: storage keys are) (label e.g.
// `predeploy-<sha>`), as `<name>.dump` plus `<name>.json` (the manifest, written last). The storage interface can't list
// a bucket, so each day also has `<YYYY-MM-DD>.index.json` naming that day's backups; retention and "the newest" read it.
// Backups from before this change (`<YYYY-MM-DD>.dump`) are still found, fetched and pruned.
//
// Known limits (to be confirmed, D42): the whole dump is held in memory (StorageProvider.upload takes a Buffer) and sent in
// one PUT, which S3-compatible stores cap at 5 GB; streaming and multipart uploads are a follow-up.
import { spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { Client } from "pg";
import { PRIVATE_PREFIX, type StorageProvider } from "../modules/storage/storage.provider";

export type BackupStore = Pick<StorageProvider, "upload" | "read" | "delete">;

export interface BackupOptions {
  /** A role that sees every row: the database owner (DATABASE_OWNER_URL). The restore test also creates a scratch database with it. */
  databaseUrl: string;
  store: BackupStore;
  /** Days a backup is kept (default 30). */
  retentionDays?: number;
  /** 32 bytes, base64: dumps are encrypted with AES-256-GCM before they leave the server. Unset: stored as pg_dump wrote them. */
  encryptionKey?: string;
  /** Folder holding pg_dump / pg_restore (default: found on PATH). */
  pgBin?: string;
  now?: () => Date;
  log?: (m: string) => void;
}

export interface Manifest {
  version: 1 | 2;
  database: string;
  date: string;
  /** The backup's name: `<date>t<HHMMSS>z[-label]` (version 2), or the date alone (version 1). */
  name?: string;
  label?: string;
  createdAt: string;
  key: string;
  bytes: number;
  sha256: string;
  encrypted: boolean;
  serverVersion: string;
  /** Row counts of every table, taken in the same snapshot pg_dump read. */
  tables: Record<string, number>;
}

/** Header of an encrypted dump; also the AES-GCM additional data, so a header swapped onto another file fails the tag. */
export const MAGIC = Buffer.from("SALONBK2");
const TAG_BYTES = 16;

/** The database name from a connection URL. */
export function databaseOf(url: string): string {
  const name = decodeURIComponent(new URL(url).pathname.slice(1));
  if (!/^[a-z_][a-z0-9_]*$/.test(name)) throw new Error(`backup: unsupported database name "${name}"`);
  return name;
}

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NAME = /^(\d{4}-\d{2}-\d{2})t\d{6}z(-[a-z0-9][a-z0-9-]{0,39})?$/;
const day = (d: Date) => d.toISOString().slice(0, 10);
const addDays = (d: Date, n: number) => new Date(d.getTime() + n * 86_400_000);
const folder = (db: string) => `${PRIVATE_PREFIX}backups/${db.replace(/_/g, "-")}/`;
/** `name` is a backup's name (or, for backups made before timestamped keys, its date). */
export const backupKey = (db: string, name: string) => `${folder(db)}${name}.dump`;
export const manifestKey = (db: string, name: string) => `${folder(db)}${name}.json`;
export const indexKey = (db: string, date: string) => `${folder(db)}${date}.index.json`;

/**
 * `2026-12-08t073000z`, or `2026-12-08t073000z-predeploy-abc1234` with a label (lower-case letters, digits, dashes). Lower
 * case because storage keys are (SAFE_KEY): the ISO "T" and "Z" are written t and z.
 */
export function backupName(now: Date, label?: string): string {
  const iso = now.toISOString();
  const name = `${iso.slice(0, 10)}t${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}z${label ? `-${label}` : ""}`;
  if (!NAME.test(name)) throw new Error(`backup: bad label "${label}" (lower-case letters, digits and dashes, up to 40)`);
  return name;
}

/** libpq settings from a URL, so the password goes in the environment and never on a command line (ps). */
export function pgEnv(url: string): NodeJS.ProcessEnv {
  const u = new URL(url);
  const env: NodeJS.ProcessEnv = {
    PGHOST: u.hostname,
    PGPORT: u.port || "5432",
    PGDATABASE: decodeURIComponent(u.pathname.slice(1)),
    ...(u.username ? { PGUSER: decodeURIComponent(u.username) } : {}),
    ...(u.password ? { PGPASSWORD: decodeURIComponent(u.password) } : {}),
  };
  const ssl = u.searchParams.get("sslmode");
  if (ssl) env.PGSSLMODE = ssl;
  return env;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv, input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env }, stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on("data", (b: Buffer) => out.push(b));
    child.stderr.on("data", (b: Buffer) => err.push(b));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0) return resolve(Buffer.concat(out));
      reject(new Error(`${cmd} exited with ${code}: ${Buffer.concat(err).toString().trim().slice(0, 2000)}`));
    });
    child.stdin.on("error", () => undefined);
    child.stdin.end(input);
  });
}

const bin = (o: BackupOptions, name: string) => (o.pgBin ? `${o.pgBin.replace(/\/$/, "")}/${name}` : name);

function key32(b64: string): Buffer {
  const k = Buffer.from(b64, "base64");
  if (k.length !== 32) throw new Error("BACKUP_ENCRYPTION_KEY must be 32 bytes, base64-encoded");
  return k;
}

/** AES-256-GCM: MAGIC, a 12-byte IV, the 16-byte tag, then the data; MAGIC is authenticated as additional data. */
export function encrypt(body: Buffer, b64: string): Buffer {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key32(b64), iv, { authTagLength: TAG_BYTES });
  c.setAAD(MAGIC);
  const data = Buffer.concat([c.update(body), c.final()]);
  return Buffer.concat([MAGIC, iv, c.getAuthTag(), data]);
}

export function decrypt(body: Buffer, b64: string): Buffer {
  if (body.length < MAGIC.length + 12 + TAG_BYTES || !body.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error("backup: not an encrypted backup (or one from an older format)");
  const iv = body.subarray(8, 20);
  const tag = body.subarray(20, 20 + TAG_BYTES);
  const d = createDecipheriv("aes-256-gcm", key32(b64), iv, { authTagLength: TAG_BYTES });
  d.setAAD(MAGIC);
  d.setAuthTag(tag);
  try {
    return Buffer.concat([d.update(body.subarray(20 + TAG_BYTES)), d.final()]);
  } catch {
    // QA: Node says only "Unsupported state or unable to authenticate data".
    throw new Error("backup: wrong BACKUP_ENCRYPTION_KEY or corrupted backup (it could not be decrypted and authenticated)");
  }
}

/** Every ordinary and partitioned table in the public schema, counted with row security off (as pg_dump reads). */
async function countTables(c: Client): Promise<Record<string, number>> {
  await c.query("SET row_security = off");
  const t = await c.query<{ name: string }>(
    `SELECT c.relname AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') ORDER BY c.relname`,
  );
  const out: Record<string, number> = {};
  for (const { name } of t.rows) {
    const r = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM public."${name.replace(/"/g, '""')}"`);
    out[name] = Number(r.rows[0]!.n);
  }
  return out;
}

/** A session-level advisory lock: one dump (and one restore test) of a database at a time, across processes. */
async function tryLock(c: Client, what: string): Promise<boolean> {
  return (await c.query<{ ok: boolean }>("SELECT pg_try_advisory_lock(hashtextextended($1, 0)) AS ok", [what])).rows[0]!.ok;
}

async function readJson<T>(o: BackupOptions, key: string): Promise<T | null> {
  const b = await o.store.read(key);
  if (!b) return null;
  try {
    return JSON.parse(b.toString("utf8")) as T;
  } catch {
    return null;
  }
}

/** The backup names of one day: those in its index, plus the day's own name for a backup from before timestamped keys. */
async function namesOf(o: BackupOptions, db: string, date: string): Promise<string[]> {
  const idx = await readJson<{ names?: unknown }>(o, indexKey(db, date));
  const names = Array.isArray(idx?.names) ? idx.names.filter((n): n is string => typeof n === "string" && NAME.test(n) && n.startsWith(date)) : [];
  return [...new Set([...names, date])];
}

async function appendIndex(o: BackupOptions, db: string, date: string, name: string): Promise<void> {
  const idx = await readJson<{ names?: unknown }>(o, indexKey(db, date));
  const names = Array.isArray(idx?.names) ? idx.names.filter((n): n is string => typeof n === "string") : [];
  const body = Buffer.from(JSON.stringify({ names: [...new Set([...names, name])].sort() }, null, 2));
  await o.store.upload({ key: indexKey(db, date), body, contentType: "application/json", contentLength: body.length, metadata: { kind: "db-backup" } });
}

/**
 * pg_dump (custom format) of the whole database. The row counts and the dump read one snapshot: a REPEATABLE READ
 * transaction exports it, counts every table, and pg_dump --snapshot reads exactly that state, so the restore test can
 * demand equal counts even while salons keep booking. An advisory lock keeps two dumps from running at once (the nightly
 * cron and a deploy's pre-migration backup). A database with no tables (a wrong URL) fails instead of saving an empty dump.
 */
export async function dumpDatabase(o: BackupOptions, opts: { label?: string } = {}): Promise<Manifest> {
  const log = o.log ?? console.log;
  const now = (o.now ?? (() => new Date()))();
  const db = databaseOf(o.databaseUrl);
  const date = day(now);
  const name = backupName(now, opts.label);
  const c = new Client({ connectionString: o.databaseUrl, application_name: "salon-backup" });
  await c.connect();
  try {
    if (!(await tryLock(c, `salon-backup:${db}`))) throw new Error(`backup: another backup of ${db} is running; try again when it has finished`);
    const serverVersion = (await c.query<{ v: string }>("SELECT current_setting('server_version') AS v")).rows[0]!.v;
    await c.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const snapshot = (await c.query<{ s: string }>("SELECT pg_export_snapshot() AS s")).rows[0]!.s;
    const tables = await countTables(c);
    if (!Object.keys(tables).length) throw new Error(`backup: ${db} has no tables (wrong database, or not migrated): nothing was saved`);
    const raw = await run(bin(o, "pg_dump"), ["--format=custom", "--compress=6", `--snapshot=${snapshot}`, "--no-password"], pgEnv(o.databaseUrl));
    await c.query("COMMIT");
    const body = o.encryptionKey ? encrypt(raw, o.encryptionKey) : raw;
    const key = backupKey(db, name);
    const manifest: Manifest = {
      version: 2,
      database: db,
      date,
      name,
      ...(opts.label ? { label: opts.label } : {}),
      createdAt: now.toISOString(),
      key,
      bytes: body.length,
      sha256: createHash("sha256").update(body).digest("hex"),
      encrypted: Boolean(o.encryptionKey),
      serverVersion,
      tables,
    };
    await o.store.upload({ key, body, contentType: "application/octet-stream", contentLength: body.length, metadata: { kind: "db-backup" } });
    // The manifest goes after the dump: a dump without one is unfinished and never restored. Then the day's index.
    const m = Buffer.from(JSON.stringify(manifest, null, 2));
    await o.store.upload({ key: manifestKey(db, name), body: m, contentType: "application/json", contentLength: m.length, metadata: { kind: "db-backup" } });
    await appendIndex(o, db, date, name);
    log(`[backup] ${key}: ${body.length} bytes, ${Object.keys(tables).length} tables, ${Object.values(tables).reduce((a, b) => a + b, 0)} rows`);
    return manifest;
  } finally {
    await c.query("ROLLBACK").catch(() => undefined);
    await c.end().catch(() => undefined); // also releases the advisory lock
  }
}

/**
 * Retention without listing the bucket (the storage interface has no list): every night the backups of the days from
 * retention+1 to retention+30 back are deleted (each day's index names them), so a missed night is caught up the next.
 * The bucket can also carry a lifecycle rule as a second guard (GO_LIVE.md §5).
 */
export async function pruneBackups(o: BackupOptions): Promise<string[]> {
  const now = (o.now ?? (() => new Date()))();
  const db = databaseOf(o.databaseUrl);
  const keep = o.retentionDays ?? 30;
  const gone: string[] = [];
  for (let i = keep + 1; i <= keep + 30; i++) {
    const date = day(addDays(now, -i));
    for (const n of await namesOf(o, db, date)) {
      for (const k of [manifestKey(db, n), backupKey(db, n)]) {
        await o.store.delete(k);
        gone.push(k);
      }
    }
    await o.store.delete(indexKey(db, date));
  }
  return gone;
}

export interface RestoreResult {
  ok: boolean;
  date: string;
  database: string;
  scratch: string;
  tables: number;
  rows: number;
  /** expected null: a restored table the manifest doesn't list (QA); restored null: a table missing from the restore. */
  mismatches: { table: string; expected: number | null; restored: number | null }[];
  ms: number;
}

/** The newest finished backup of one day (by its manifest's createdAt), or null. */
async function newestOfDay(o: BackupOptions, db: string, date: string): Promise<Manifest | null> {
  let best: Manifest | null = null;
  for (const n of await namesOf(o, db, date)) {
    const m = await readJson<Manifest>(o, manifestKey(db, n));
    if (m && (!best || m.createdAt > best.createdAt)) best = m;
  }
  return best;
}

/** The newest finished backup (one with a manifest) in the last `days` days. */
export async function latestManifest(o: BackupOptions, days = 8): Promise<Manifest | null> {
  const now = (o.now ?? (() => new Date()))();
  const db = databaseOf(o.databaseUrl);
  for (let i = 0; i < days; i++) {
    const m = await newestOfDay(o, db, day(addDays(now, -i)));
    if (m) return m;
  }
  return null;
}

/** A backup's plain pg_dump file (custom format): checked against the manifest's SHA-256, then decrypted. */
async function readDump(o: BackupOptions, m: Manifest, what: string): Promise<Buffer> {
  // With a key set, every backup must be encrypted: a plain one in the bucket was not made by this system.
  if (o.encryptionKey && !m.encrypted) throw new Error(`${what}: ${m.key} is not encrypted but BACKUP_ENCRYPTION_KEY is set: refusing it`);
  if (m.encrypted && !o.encryptionKey) throw new Error(`${what}: ${m.key} is encrypted: set BACKUP_ENCRYPTION_KEY (the key kept off the server)`);
  const stored = await o.store.read(m.key);
  if (!stored) throw new Error(`${what}: ${m.key} is missing`);
  if (createHash("sha256").update(stored).digest("hex") !== m.sha256) throw new Error(`${what}: ${m.key} does not match its checksum`);
  return m.encrypted ? decrypt(stored, o.encryptionKey ?? "") : stored;
}

/**
 * A real restore (GO_LIVE.md §5): a backup as a plain pg_dump custom-format file, verified and decrypted, ready for
 * pg_restore. `which` is a backup's name (`2026-12-08t073000z…`), a date (the newest of that day), or nothing (the
 * newest of the last 8 days).
 */
export async function fetchBackup(o: BackupOptions, which?: string): Promise<{ manifest: Manifest; dump: Buffer }> {
  const db = databaseOf(o.databaseUrl);
  let m: Manifest | null;
  if (which && NAME.test(which)) m = await readJson<Manifest>(o, manifestKey(db, which));
  else if (which) {
    if (!DATE.test(which)) throw new Error(`fetch: give a date (YYYY-MM-DD) or a backup's name (YYYY-MM-DDtHHMMSSz…), not "${which}"`);
    m = await newestOfDay(o, db, which);
  } else m = await latestManifest(o);
  if (!m) throw new Error(`fetch: no finished backup ${which ? `for ${which}` : "in the last 8 days"}`);
  return { manifest: m, dump: await readDump(o, m, "fetch") };
}

/**
 * The scratch database of the restore test: `<database>_rc_<8 hex>`, a name only this test makes (the hash of the live
 * database's name), within Postgres's 63 characters, and never the live database itself.
 */
export function scratchName(db: string): string {
  const hash = createHash("sha256").update(`restore-check:${db}`).digest("hex").slice(0, 8);
  const name = `${db.slice(0, 63 - 12)}_rc_${hash}`;
  if (name === db || !/^[a-z_][a-z0-9_]*_rc_[0-9a-f]{8}$/.test(name)) throw new Error(`restore check: refusing scratch database name "${name}"`);
  return name;
}

/**
 * The restore drill: the newest backup is downloaded, checked against its SHA-256, decrypted, restored with pg_restore
 * into a scratch database on the same server (scratchName(), dropped again afterwards), and every table's row count must
 * equal the count taken when it was dumped. An advisory lock keeps two restore tests from sharing the scratch database.
 */
export async function restoreCheck(o: BackupOptions, opts: { manifest?: Manifest; keepScratch?: boolean } = {}): Promise<RestoreResult> {
  const log = o.log ?? console.log;
  const started = Date.now();
  const m = opts.manifest ?? (await latestManifest(o));
  if (!m) throw new Error("restore check: no finished backup in the last 8 days");
  const dump = await readDump(o, m, "restore check");

  const live = databaseOf(o.databaseUrl);
  const scratch = scratchName(live);
  if (scratch === live || scratch === m.database) throw new Error("restore check: the scratch database would be the live one");
  const adminUrl = new URL(o.databaseUrl);
  adminUrl.pathname = "/postgres";
  const scratchUrl = new URL(o.databaseUrl);
  scratchUrl.pathname = `/${scratch}`;
  const admin = new Client({ connectionString: adminUrl.toString(), application_name: "salon-restore-check" });
  await admin.connect();
  let locked = false;
  try {
    locked = await tryLock(admin, `salon-restore-check:${scratch}`);
    if (!locked) throw new Error(`restore check: another restore test of ${live} is running`);
    await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`);
    await admin.query(`CREATE DATABASE "${scratch}"`);
    // --no-owner / --no-acl: the scratch copy belongs to whoever runs the check; roles and grants aren't what's tested.
    await run(bin(o, "pg_restore"), ["--no-owner", "--no-acl", "--exit-on-error", "--no-password", "--dbname", scratch], { ...pgEnv(scratchUrl.toString()) }, dump);
    const c = new Client({ connectionString: scratchUrl.toString(), application_name: "salon-restore-check" });
    await c.connect();
    let restored: Record<string, number>;
    try {
      restored = await countTables(c);
    } finally {
      await c.end().catch(() => undefined);
    }
    const mismatches: RestoreResult["mismatches"] = Object.entries(m.tables)
      .filter(([t, n]) => restored[t] !== n)
      .map(([t, n]) => ({ table: t, expected: n, restored: restored[t] ?? null }));
    // QA: a table the restore has and the manifest doesn't list is flagged too (the dump and its manifest disagree).
    for (const [t, n] of Object.entries(restored)) if (!(t in m.tables)) mismatches.push({ table: t, expected: null, restored: n });
    const result: RestoreResult = {
      ok: mismatches.length === 0,
      date: m.date,
      database: m.database,
      scratch,
      tables: Object.keys(m.tables).length,
      rows: Object.values(m.tables).reduce((a, b) => a + b, 0),
      mismatches,
      ms: Date.now() - started,
    };
    log(`[backup] restore check of ${m.key}: ${result.ok ? "OK" : `FAILED (${mismatches.length} tables differ)`}, ${result.tables} tables, ${result.rows} rows, ${result.ms} ms`);
    return result;
  } finally {
    if (locked && !opts.keepScratch) await admin.query(`DROP DATABASE IF EXISTS "${scratch}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined); // also releases the advisory lock
  }
}
