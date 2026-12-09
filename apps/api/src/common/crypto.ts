import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { hash as argonHash, verify as argonVerify } from "@node-rs/argon2";

/** Opaque random token for links and cookies (256 bits, base64url). */
export function randomToken(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

/** Lookup hash for refresh/auth tokens: HMAC-SHA256 with a server pepper, so a DB leak alone cannot forge tokens. */
export function tokenHash(pepper: string, token: string): string {
  return createHmac("sha256", pepper).update(token).digest("hex");
}

/** Plain sha256 hex: used where a SECURITY DEFINER lookup must match the hash in SQL (invites, manage links). */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// argon2id, OWASP 2024 minimum profile (m=19 MiB, t=2, p=1).
const ARGON = { memoryCost: 19_456, timeCost: 2, parallelism: 1 } as const;

export function hashPassword(password: string): Promise<string> {
  return argonHash(password, ARGON);
}

export async function verifyPassword(hash: string | null | undefined, password: string): Promise<boolean> {
  if (!hash) {
    // Same work as a real check so missing users can't be told apart by timing.
    await argonHash(password, ARGON);
    return false;
  }
  try {
    return await argonVerify(hash, password);
  } catch {
    return false;
  }
}

/** AES-256-GCM (base64(iv[12] | tag[16] | ciphertext)): one implementation for the API, the voice service and the worker. */
export { decrypt, encrypt } from "@salon/server-kit";
