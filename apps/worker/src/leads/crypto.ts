// The API seals a salon's provider tokens with AES-256-GCM (base64(iv[12] | tag[16] | ciphertext)) under ENCRYPTION_KEY;
// the worker reads them with the same key and the same implementation (@salon/server-kit crypto.ts, Phase 18A).
export { decrypt } from "@salon/server-kit";
