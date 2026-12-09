// Provider secrets at rest (SECURITY.md "Secrets at rest"): AES-256-GCM under ENCRYPTION_KEY (32 bytes, base64).
// Moved here from apps/api/src/common/crypto.ts (Phase 18A) so the API, the voice service and the worker seal and open
// a salon's keys with one implementation; the format is unchanged: base64(iv[12] | tag[16] | ciphertext).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";

/** AES-256-GCM. Output: base64(iv[12] | tag[16] | ciphertext). */
export function encrypt(keyB64: string, plain: string): string {
  const key = Buffer.from(keyB64, "base64");
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

export function decrypt(keyB64: string, sealed: string): string {
  const key = Buffer.from(keyB64, "base64");
  const buf = Buffer.from(sealed, "base64");
  if (buf.length < 29) throw new Error("ciphertext too short");
  const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}
