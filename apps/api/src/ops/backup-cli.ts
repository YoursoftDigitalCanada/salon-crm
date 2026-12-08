// Phase 17 (Dev B): the backup command the server's cron runs (infra/backup.cron, GO_LIVE.md §4):
//   node dist/ops/backup-cli.js nightly        dump + 30-day retention; on BACKUP_RESTORE_CHECK_DAY also the restore test
//   node dist/ops/backup-cli.js dump [label]   dump + retention only; infra/deploy.sh labels its pre-migration dump
//                                               predeploy-<sha> (the key becomes <date>t<HHMMSS>z-predeploy-<sha>.dump)
//   node dist/ops/backup-cli.js restore-check  restore the newest backup into a scratch database and compare row counts
//   node dist/ops/backup-cli.js fetch [YYYY-MM-DD | name] > db.dump   a backup, verified and decrypted, to stdout
//                                               (a real restore: GO_LIVE.md §5; messages go to stderr)
// Storage is the API's own StorageModule (STORAGE_DRIVER and its settings from the same .env), so backups follow the
// salons' files to the Canadian S3-compatible bucket (review log #80), under private/backups/.
import "reflect-metadata";
import { type DynamicModule, Global, Module } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { captureError, flushSentry, initSentry, loadEnv } from "@salon/server-kit";
import { z } from "zod";
import { assertProductionStorage, readEnv } from "../env";
import { ENV } from "../infra/infra.module";
import { StorageModule } from "../modules/storage/storage.module";
import { STORAGE, type StorageProvider } from "../modules/storage/storage.provider";
import { dumpDatabase, fetchBackup, pruneBackups, restoreCheck, type BackupOptions } from "./backup";

const blank = (v: unknown) => (v === "" ? undefined : v);
export const backupEnvSchema = z.object({
  /** The database owner (as DATABASE_OWNER_URL): sees every row past row-level security, and may create the scratch database. */
  BACKUP_DATABASE_URL: z.preprocess(blank, z.string().regex(/^postgres(ql)?:\/\//, "BACKUP_DATABASE_URL must start with postgres://").optional()),
  DATABASE_OWNER_URL: z.preprocess(blank, z.string().regex(/^postgres(ql)?:\/\//).optional()),
  BACKUP_RETENTION_DAYS: z.coerce.number().int().min(1).max(365).default(30),
  /** 32 bytes, base64 (`openssl rand -base64 32`). Kept OUTSIDE the server too: without it no backup can be read. */
  BACKUP_ENCRYPTION_KEY: z.preprocess(blank, z.string().refine((v) => Buffer.from(v, "base64").length === 32, "BACKUP_ENCRYPTION_KEY must be 32 bytes, base64-encoded").optional()),
  /** UTC weekday of the weekly restore test (0 = Sunday). */
  BACKUP_RESTORE_CHECK_DAY: z.coerce.number().int().min(0).max(6).default(0),
  /** Optional dead-man's switch: an uptime monitor's heartbeat URL, called (GET, no data) after each successful run. */
  BACKUP_HEARTBEAT_URL: z.preprocess(blank, z.string().url().optional()),
  /** Folder with pg_dump and pg_restore when they aren't on PATH. */
  PG_BIN: z.preprocess(blank, z.string().optional()),
});
export type BackupEnv = z.infer<typeof backupEnvSchema>;

/**
 * Production refuses what would make a backup worthless (review fix D32, D41): a local folder for storage (the dump would
 * sit on the server it is meant to survive), and no encryption key (dumps of every salon's clients in plain text).
 */
export function assertBackupSafe(env: { NODE_ENV?: string; STORAGE_DRIVER?: string }, b: BackupEnv): void {
  assertProductionStorage(env);
  if (env.NODE_ENV !== "production") return;
  if (!b.BACKUP_ENCRYPTION_KEY) throw new Error("BACKUP_ENCRYPTION_KEY is required in production (openssl rand -base64 32; keep a copy off the server)");
}

@Global()
@Module({})
class OpsEnvModule {
  static forRoot(env: unknown): DynamicModule {
    return { module: OpsEnvModule, providers: [{ provide: ENV, useValue: env }], exports: [ENV] };
  }
}

/** The API's storage provider, made exactly as the API makes it (StorageModule's factory). */
export async function openStorage(env: ReturnType<typeof readEnv>): Promise<{ storage: StorageProvider; close: () => Promise<void> }> {
  @Module({ imports: [OpsEnvModule.forRoot(env), StorageModule] })
  class BackupModule {}
  const ctx = await NestFactory.createApplicationContext(BackupModule, { logger: false });
  return { storage: ctx.get<StorageProvider>(STORAGE), close: () => ctx.close() };
}

export function backupOptions(b: BackupEnv, storage: StorageProvider, log: (m: string) => void = console.log): BackupOptions {
  const databaseUrl = b.BACKUP_DATABASE_URL ?? b.DATABASE_OWNER_URL;
  if (!databaseUrl) throw new Error("BACKUP_DATABASE_URL (or DATABASE_OWNER_URL) is required for backups");
  return { databaseUrl, store: storage, retentionDays: b.BACKUP_RETENTION_DAYS, encryptionKey: b.BACKUP_ENCRYPTION_KEY, pgBin: b.PG_BIN, log };
}

export async function runBackupCommand(cmd: string, b: BackupEnv, o: BackupOptions, now = new Date(), label?: string): Promise<boolean> {
  let ok = true;
  if (cmd === "dump" || cmd === "nightly") {
    await dumpDatabase(o, { label: cmd === "dump" ? label : undefined });
    const gone = await pruneBackups(o);
    o.log?.(`[backup] retention: checked ${gone.length / 2} old days (kept ${b.BACKUP_RETENTION_DAYS})`);
  }
  if (cmd === "restore-check" || (cmd === "nightly" && now.getUTCDay() === b.BACKUP_RESTORE_CHECK_DAY)) {
    const r = await restoreCheck(o);
    if (!r.ok) {
      ok = false;
      const err = new Error(`restore check failed: ${r.mismatches.map((x) => `${x.table} ${x.expected ?? "not in manifest"}≠${x.restored ?? "missing"}`).join(", ")}`);
      console.error(err.message);
      captureError(err, { job: "backup.restore_check" });
    }
  }
  if (ok && b.BACKUP_HEARTBEAT_URL) await fetch(b.BACKUP_HEARTBEAT_URL, { signal: AbortSignal.timeout(10_000) }).catch((e: unknown) => console.error(`[backup] heartbeat: ${String(e)}`));
  return ok;
}

async function main() {
  const cmd = process.argv[2] ?? "";
  if (!["nightly", "dump", "restore-check", "fetch"].includes(cmd)) {
    console.error("usage: backup-cli.js nightly | dump [label] | restore-check | fetch [YYYY-MM-DD | name]");
    process.exit(2);
  }
  const env = readEnv();
  initSentry({ dsn: env.SENTRY_DSN, service: "backup", environment: env.SENTRY_ENVIRONMENT });
  const b = loadEnv(backupEnvSchema);
  try {
    assertBackupSafe(env, b);
  } catch (err) {
    console.error(`[backup] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
  const { storage, close } = await openStorage(env);
  try {
    if (cmd === "fetch") {
      // stdout carries the dump itself, so every message goes to stderr.
      const { manifest, dump } = await fetchBackup(backupOptions(b, storage, console.error), process.argv[3]);
      await new Promise<void>((resolve, reject) => process.stdout.write(dump, (e) => (e ? reject(e) : resolve())));
      console.error(`[backup] fetched ${manifest.key}: ${dump.length} bytes, ${Object.keys(manifest.tables).length} tables, dumped ${manifest.createdAt}`);
      return;
    }
    const ok = await runBackupCommand(cmd, b, backupOptions(b, storage), new Date(), process.argv[3]);
    process.exitCode = ok ? 0 : 1;
  } catch (err) {
    console.error(`[backup] ${cmd} failed: ${err instanceof Error ? err.message : String(err)}`);
    captureError(err, { job: `backup.${cmd}` });
    process.exitCode = 1;
  } finally {
    await close();
    await flushSentry();
  }
}

if (require.main === module) void main();
