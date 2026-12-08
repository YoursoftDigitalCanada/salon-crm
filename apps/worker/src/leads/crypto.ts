// Copied from apps/api/src/common/crypto.ts (decrypt): the API seals a salon's provider tokens with AES-256-GCM
// (base64(iv[12] | tag[16] | ciphertext)) under ENCRYPTION_KEY; the worker reads the Lead Ads Page token with the same key.
import { createDecipheriv } from "node:crypto";

export function decrypt(keyB64: string, sealed: string): string {
  const key = Buffer.from(keyB64, "base64");
  const buf = Buffer.from(sealed, "base64");
  if (buf.length < 29) throw new Error("ciphertext too short");
  const d = createDecipheriv("aes-256-gcm", key, buf.subarray(0, 12));
  d.setAuthTag(buf.subarray(12, 28));
  return Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString("utf8");
}
