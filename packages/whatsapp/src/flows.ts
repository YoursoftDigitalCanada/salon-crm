// WhatsApp Flows with an endpoint (PLAN.md §2I "Book via WhatsApp, structured", review log #60), from Meta's pages read
// 2026-12-08: "Implement endpoints for Flows", "Flows Encryption", "Flows API", "Flow JSON" and Meta's own Node.js
// example (github.com/WhatsApp/WhatsApp-Flows-Tools, examples/endpoint/nodejs/book-appointment, src/encryption.js),
// whose encryption this copies:
// - the app sends { encrypted_flow_data, encrypted_aes_key, initial_vector }, all base64; the AES key is RSA-OAEP with
//   SHA-256 (and MGF1 SHA-256) under the number's business public key; the data is AES-128-GCM with the 16-byte tag at
//   its end;
// - the answer is AES-128-GCM under the same key with every bit of the IV inverted, tag appended, sent as base64 text;
// - a request that can't be decrypted gets HTTP 421 (the app fetches the public key again); a bad signature 432; a flow
//   token no longer good 427 (Meta's "Business Endpoint Error Codes").
import { createCipheriv, createDecipheriv, generateKeyPairSync, privateDecrypt, publicEncrypt, randomBytes, constants } from "node:crypto";
import { call, type Fetch } from "@salon/channels";
import { GRAPH_BASE, GRAPH_VERSION, graph, graphError } from "./cloud";

export class WaFlowError extends Error {
  constructor(
    readonly status: 421 | 427 | 432,
    message: string,
  ) {
    super(message);
  }
}

export interface WaFlowSealed {
  encrypted_flow_data: string;
  encrypted_aes_key: string;
  initial_vector: string;
}

/** What the Flow asks (decrypted): `ping` (health check), INIT, BACK or data_exchange, or an error notification. */
export interface WaFlowRequest {
  version: string;
  action: string;
  screen?: string;
  data?: Record<string, unknown>;
  flow_token?: string;
}

/** A 2048-bit RSA key pair for a number's Flows (PEM: SPKI public, PKCS#8 private). */
export function waFlowKeyPair() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
  return { publicPem: publicKey, privatePem: privateKey };
}

/** Opens a request with the number's private key. Throws WaFlowError(421) when it can't. */
export function waFlowOpen(body: unknown, privatePem: string): { request: WaFlowRequest; aesKey: Buffer; iv: Buffer } {
  const b = (body ?? {}) as Partial<WaFlowSealed>;
  if (typeof b.encrypted_flow_data !== "string" || typeof b.encrypted_aes_key !== "string" || typeof b.initial_vector !== "string") throw new WaFlowError(421, "Not an encrypted Flow request");
  try {
    const aesKey = privateDecrypt({ key: privatePem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(b.encrypted_aes_key, "base64"));
    const data = Buffer.from(b.encrypted_flow_data, "base64");
    const iv = Buffer.from(b.initial_vector, "base64");
    const decipher = createDecipheriv(`aes-${aesKey.length * 8}-gcm` as "aes-128-gcm", aesKey, iv);
    decipher.setAuthTag(data.subarray(-16));
    const text = Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString("utf8");
    return { request: JSON.parse(text) as WaFlowRequest, aesKey, iv };
  } catch {
    throw new WaFlowError(421, "The Flow request could not be decrypted");
  }
}

/** Seals the answer for the app: same key, inverted IV. */
export function waFlowSeal(response: unknown, aesKey: Buffer, iv: Buffer): string {
  const flipped = Buffer.from(iv.map((x) => ~x & 0xff));
  const cipher = createCipheriv(`aes-${aesKey.length * 8}-gcm` as "aes-128-gcm", aesKey, flipped);
  return Buffer.concat([cipher.update(JSON.stringify(response), "utf8"), cipher.final(), cipher.getAuthTag()]).toString("base64");
}

/**
 * What the WhatsApp app does, for the local stand-in and tests: seals a request with the business public key and opens
 * the endpoint's answer.
 */
export function waFlowClient(publicPem: string) {
  return {
    seal(request: WaFlowRequest) {
      const aesKey = randomBytes(16);
      const iv = randomBytes(16);
      const cipher = createCipheriv("aes-128-gcm", aesKey, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(request), "utf8"), cipher.final(), cipher.getAuthTag()]);
      const key = publicEncrypt({ key: publicPem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, aesKey);
      return { body: { encrypted_flow_data: data.toString("base64"), encrypted_aes_key: key.toString("base64"), initial_vector: iv.toString("base64") } as WaFlowSealed, aesKey, iv };
    },
    open(text: string, aesKey: Buffer, iv: Buffer): unknown {
      const data = Buffer.from(text, "base64");
      const decipher = createDecipheriv("aes-128-gcm", aesKey, Buffer.from(iv.map((x) => ~x & 0xff)));
      decipher.setAuthTag(data.subarray(-16));
      return JSON.parse(Buffer.concat([decipher.update(data.subarray(0, -16)), decipher.final()]).toString("utf8"));
    },
  };
}

/** Uploads (and has Meta sign) a number's business public key: POST /{phone-number-id}/whatsapp_business_encryption. */
export async function waSetBusinessPublicKey(fetchImpl: Fetch, token: string, phoneNumberId: string, publicPem: string, base = GRAPH_BASE) {
  const { status, json } = await call(fetchImpl, "WhatsApp", `${base}/${GRAPH_VERSION}/${encodeURIComponent(phoneNumberId)}/whatsapp_business_encryption`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ business_public_key: publicPem }).toString(),
  });
  if (status >= 400 || (json as { success?: unknown } | null)?.success !== true) throw graphError(status, json);
}

export type WaFlowCategory = "SIGN_UP" | "SIGN_IN" | "APPOINTMENT_BOOKING" | "LEAD_GENERATION" | "CONTACT_US" | "CUSTOMER_SUPPORT" | "SURVEY" | "OTHER";
export interface WaFlowValidationError {
  error: string;
  message: string;
}

/** Creates a Flow on the account, with its JSON and endpoint, published in the same call when asked (Flows API). */
export async function waCreateFlow(
  fetchImpl: Fetch,
  token: string,
  wabaId: string,
  def: { name: string; categories: WaFlowCategory[]; flowJson: object; endpointUri: string; publish: boolean },
  base = GRAPH_BASE,
): Promise<{ id: string; validationErrors: WaFlowValidationError[] }> {
  const json = await graph(fetchImpl, token, "POST", `${encodeURIComponent(wabaId)}/flows`, { name: def.name, categories: def.categories, flow_json: JSON.stringify(def.flowJson), endpoint_uri: def.endpointUri, publish: def.publish }, base);
  if (typeof json.id !== "string" || !json.id) throw graphError(500, json);
  const errors = Array.isArray(json.validation_errors) ? (json.validation_errors as Array<Record<string, unknown>>) : [];
  return { id: json.id, validationErrors: errors.map((e) => ({ error: String(e.error ?? ""), message: String(e.message ?? "") })) };
}

/** Publishes a Flow: POST /{flow-id}/publish. */
export async function waPublishFlow(fetchImpl: Fetch, token: string, flowId: string, base = GRAPH_BASE) {
  const json = await graph(fetchImpl, token, "POST", `${encodeURIComponent(flowId)}/publish`, {}, base);
  if (json.success !== true) throw graphError(500, json);
}

/** A Flow's status, as the Flows API reports it (DRAFT, PUBLISHED, DEPRECATED, BLOCKED, THROTTLED). */
export async function waFlowStatus(fetchImpl: Fetch, token: string, flowId: string, base = GRAPH_BASE) {
  const json = await graph(fetchImpl, token, "GET", `${encodeURIComponent(flowId)}?fields=id,status,validation_errors`, undefined, base);
  return typeof json.status === "string" ? json.status : null;
}
