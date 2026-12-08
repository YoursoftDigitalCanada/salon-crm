import type { NestFastifyApplication } from "@nestjs/platform-fastify";
import { createPrisma, DEMO, type PrismaClient } from "@salon/db";
import { Redis } from "ioredis";
import pg from "pg";
import { createApp } from "../src/bootstrap";
import { decrypt, encrypt, hashPassword } from "../src/common/crypto";
import { totp } from "../src/common/totp";
import { type Env, readEnv } from "../src/env";

export const ORIGIN = "http://localhost:5173";
export const PASSWORD = "correct horse battery";

export function testEnv(overrides: Record<string, string> = {}): Env {
  return readEnv({
    NODE_ENV: "test",
    DATABASE_URL: process.env.TEST_DATABASE_URL ?? "postgresql://localhost:5432/postgres",
    REDIS_URL: process.env.TEST_REDIS_URL ?? "redis://localhost:6379/5",
    CORS_ORIGINS: ORIGIN,
    WEB_URL: ORIGIN,
    API_PUBLIC_URL: "http://api.test",
    JWT_ACCESS_SECRET: "test-access-secret-0123456789abcdef0123456789",
    REFRESH_TOKEN_PEPPER: "test-refresh-pepper-0123456789abcdef012345678",
    ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64"),
    MAIL_TRANSPORT: "capture",
    // Each harness has its own uploads folder, so it gets its own queues too: a job must run where its file is.
    QUEUE_PREFIX: `test-${process.pid}-${Math.random().toString(36).slice(2, 8)}`,
    // Phase 17 review: the salon purge's cross-salon steps run as the worker's login, as in production (D51).
    ...(process.env.TEST_WORKER_URL ? { DATABASE_WORKER_URL: process.env.TEST_WORKER_URL } : {}),
    ...overrides,
  });
}

export interface Harness {
  app: NestFastifyApplication;
  env: Env;
  prisma: PrismaClient;
  owner: pg.Client;
  redis: Redis;
  close(): Promise<void>;
}

export async function openHarness(overrides: Record<string, string> = {}): Promise<Harness> {
  const env = testEnv(overrides);
  const app = await createApp(env, { logger: false });
  await app.init();
  await app.getHttpAdapter().getInstance().ready();
  const prisma = createPrisma({ url: env.DATABASE_URL });
  const owner = new pg.Client({ connectionString: process.env.TEST_OWNER_URL });
  await owner.connect();
  const redis = new Redis(env.REDIS_URL);
  // Phase 16 review: platform admins need 2FA on before any /admin route works, so the test admin always has it
  // (with a known secret; login() below completes the code step for it).
  await prisma.user.updateMany({ where: { email: DEMO.platformAdmin, totpSecretEnc: null }, data: { totpSecretEnc: encrypt(env.ENCRYPTION_KEY, TEST_TOTP_SECRET) } });
  return {
    app,
    env,
    prisma,
    owner,
    redis,
    async close() {
      await app.close();
      await Promise.all([prisma.$disconnect(), owner.end(), redis.quit()]);
    },
  };
}

export interface Res {
  status: number;
  body: any; // eslint-disable-line @typescript-eslint/no-explicit-any -- test responses are checked field by field
  cookies: Record<string, { value: string; raw: string }>;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * Jest runs spec files in parallel worker processes that share one database and one Redis, so anything that must be
 * unique across the run carries the worker's identity, not just a per-process counter.
 */
const WORKER = Number(process.env.JEST_WORKER_ID ?? 0) & 255;
const RUN = `${process.pid.toString(36)}w${WORKER}`;

/**
 * Jest loads this file again for every spec file, so a plain counter starts over in each suite while the Redis rate
 * limits (sign-ups per IP, …) carry over from the suites that ran before in the same worker. The suite's load time
 * keeps its addresses apart from those (suites in one worker run one after another); the worker id keeps workers apart.
 */
const LOADED = Date.now();
let ipCounter = 1;
/** A fresh client IP per call site, so rate limits don't bleed between tests, suites or parallel workers. */
export function freshIp(): string {
  ipCounter++;
  const hex = (n: number) => (n & 0xffff).toString(16);
  // Phase 17: rate limits count an IPv6 client per /64 network (common/ip.ts), so everything that keeps test
  // addresses apart (worker, suite load time, counter) sits in the first 64 bits, as it sat in the last 64 before.
  return `fd${(WORKER & 0xff).toString(16).padStart(2, "0")}:${hex(Math.floor(LOADED / 0x10000))}:${hex(LOADED)}:${hex(ipCounter)}::1`;
}

export async function call(
  h: Harness,
  method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
  url: string,
  opts: { token?: string; body?: unknown; cookie?: string; origin?: string | null; ip?: string; headers?: Record<string, string> } = {},
): Promise<Res> {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  if (opts.cookie) headers.cookie = `rt=${opts.cookie}`;
  if (opts.origin !== null) headers.origin = opts.origin ?? ORIGIN;
  if (opts.body !== undefined) headers["content-type"] = "application/json";
  const r = await h.app.inject({
    method,
    url: `/api/v1${url}`,
    headers,
    payload: opts.body === undefined ? undefined : JSON.stringify(opts.body),
    remoteAddress: opts.ip ?? "127.0.0.1",
  });
  const cookies: Res["cookies"] = {};
  for (const c of r.cookies as { name: string; value: string }[]) cookies[c.name] = { value: c.value, raw: "" };
  const set = r.headers["set-cookie"];
  for (const raw of Array.isArray(set) ? set : set ? [set] : []) {
    const name = raw.split("=")[0]!;
    if (cookies[name]) cookies[name]!.raw = raw;
  }
  let body: unknown = null;
  try {
    body = r.body ? r.json() : null;
  } catch {
    body = r.body;
  }
  return { status: r.statusCode, body, cookies, headers: r.headers as Res["headers"] };
}

/** Latest captured mail to an address (optionally of a kind). */
export async function lastMail(h: Harness, to: string, kind?: string): Promise<{ link: string; subject: string; kind: string } | null> {
  const r = await call(h, "GET", `/dev/mail?to=${encodeURIComponent(to)}${kind ? `&kind=${kind}` : ""}`);
  return (r.body?.data?.[0] as { link: string; subject: string; kind: string } | undefined) ?? null;
}

/** Mail is sent in the background: wait for it to land. */
export async function waitForMail(h: Harness, to: string, kind: string, notLink?: string): Promise<{ link: string; subject: string; kind: string }> {
  for (let i = 0; i < 50; i++) {
    const m = await lastMail(h, to, kind);
    if (m && m.link !== notLink) return m;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

export function tokenFromLink(link: string): string {
  return new URL(link).searchParams.get("token")!;
}

let seq = 0;
export function uniqueEmail(tag = "user"): string {
  seq++;
  return `${tag}.${Date.now().toString(36)}.${RUN}.${seq}@example.test`;
}

export async function register(h: Harness, over: Record<string, unknown> = {}) {
  const email = (over.email as string) ?? uniqueEmail("owner");
  const r = await call(h, "POST", "/auth/register", {
    body: { name: "Test Owner", email, password: PASSWORD, businessName: `Salon ${seq}`, timezone: "Asia/Kolkata", ...over },
    ip: freshIp(),
  });
  return { ...r, email, token: r.body?.accessToken as string, cookie: r.cookies.rt?.value as string };
}

/** The test platform admin's TOTP secret (base32), set by openHarness. Only test users ever have this one. */
export const TEST_TOTP_SECRET = "JBSWY3DPEHPK3PXPJBSWY3DPEHPK3PXP";

/** A valid code for a user with the test secret, never refused as a replay (tests sign in many times a minute). */
export async function testTotp(h: Harness, userId: string): Promise<string> {
  const used = await h.redis.keys(`mfa:used:${userId}:*`);
  if (used.length) await h.redis.del(...used);
  return totp(TEST_TOTP_SECRET);
}

export async function login(h: Harness, email: string, password = PASSWORD, extra: Record<string, unknown> = {}) {
  let r = await call(h, "POST", "/auth/login", { body: { email, password, ...extra }, ip: freshIp() });
  // A user with the test TOTP secret (the platform admin) gets the second step done for them; any other user with 2FA
  // on gets the MFA answer back unchanged, as before.
  if (r.status === 200 && r.body?.mfaRequired) {
    const u = await h.prisma.user.findUnique({ where: { email }, select: { id: true, totpSecretEnc: true } });
    if (u?.totpSecretEnc && decrypt(h.env.ENCRYPTION_KEY, u.totpSecretEnc) === TEST_TOTP_SECRET) {
      r = await call(h, "POST", "/auth/2fa/verify", { body: { mfaToken: r.body.mfaToken, code: await testTotp(h, u.id) }, ip: freshIp() });
    }
  }
  return { ...r, token: r.body?.accessToken as string, cookie: r.cookies.rt?.value as string };
}

/** Give the seeded demo users a known password (the seed creates them without one). */
export async function setDemoPasswords(h: Harness): Promise<void> {
  const hash = await hashPassword(PASSWORD);
  await h.prisma.user.updateMany({ where: { email: { in: Object.values(DEMO.users) } }, data: { passwordHash: hash } });
}

export async function loginAs(h: Harness, email: string, tenantId?: string): Promise<string> {
  const r = await login(h, email, PASSWORD, tenantId ? { tenantId } : {});
  if (r.status !== 200) throw new Error(`login ${email} failed: ${r.status} ${JSON.stringify(r.body)}`);
  return r.token;
}

export { DEMO };

/** Invite someone into the caller's salon and accept as a new account; returns their access token. */
export async function joinAs(h: Harness, ownerToken: string, role: string): Promise<{ email: string; token: string; cookie: string }> {
  const email = uniqueEmail(role);
  const inv = await call(h, "POST", "/invitations", { token: ownerToken, body: { email, role } });
  if (inv.status !== 201) throw new Error(`invite failed: ${inv.status} ${JSON.stringify(inv.body)}`);
  const mail = await waitForMail(h, email, "invitation");
  const acc = await call(h, "POST", `/invitations/${tokenFromLink(mail.link)}/accept`, { body: { name: role, password: PASSWORD }, ip: freshIp() });
  if (acc.status !== 200) throw new Error(`accept failed: ${acc.status} ${JSON.stringify(acc.body)}`);
  return { email, token: acc.body.accessToken as string, cookie: acc.cookies.rt!.value };
}

/** Listen on a free port (Socket.IO needs a real server, inject() is not enough). */
export async function listen(h: Harness): Promise<string> {
  await h.app.listen(0, "127.0.0.1");
  const addr = h.app.getHttpServer().address() as { port: number };
  return `http://127.0.0.1:${addr.port}`;
}
