// Reading one Lead Ads lead, from Meta's "Retrieving leads" guide read 2026-12-09
// (developers.facebook.com/docs/marketing-api/guides/lead-ads/retrieving): GET https://graph.facebook.com/<version>/
// <LEAD_ID> with a Page (or User) token, `leads_retrieval` needed; the answer is { created_time, id, ad_id, form_id,
// field_data: [{ name, values: [...] }] }. Field names are the form's question ids: the guide shows `full_name` and
// `email`; `phone_number`, `first_name` and `last_name` (Meta's other standard questions) are to be confirmed. Errors,
// from the Graph API error handling guide (developers.facebook.com/docs/graph-api/guides/error-handling): code 190, or
// subcodes 463 (expired) / 467 (invalid) / 460 (password changed), or 102, mean the token no longer works (connect
// again); 10 and 200-299 are permission errors (connect again with the permission); 1, 2, 4, 17, 341 are temporary ("wait and retry"), as are 5xx / 429 and no answer.
import { call, ChannelError, type Fetch } from "@salon/channels";

/** The repo's Graph version (packages/whatsapp GRAPH_VERSION); the guide's examples show v27.0. */
export const GRAPH_VERSION = "v25.0";
export const GRAPH_BASE = "https://graph.facebook.com";

export interface MetaLeadData {
  id: string;
  createdTime: string | null;
  formId: string | null;
  fields: Array<{ name: string; value: string }>;
}

/** The token is no longer accepted: the salon must connect the Page again. */
export class MetaTokenExpired extends Error {}
/**
 * The token works but may not read this lead (Graph API error handling guide: code 10 "API permission denied", 200-299
 * "API permission" — e.g. leads_retrieval missing, or the person lost their role on the Page): trying again won't
 * help either; the salon must connect again with the permission (Phase 14 review).
 */
export class MetaPermissionDenied extends Error {}

const EXPIRED_CODES = new Set([190, 102]);
const EXPIRED_SUBCODES = new Set([460, 463, 467]);
const TEMPORARY_CODES = new Set([1, 2, 4, 17, 341]);
const isPermission = (code: number | undefined) => code === 10 || (code !== undefined && code >= 200 && code <= 299);

export function metaError(status: number, json: unknown): Error {
  const e = ((json ?? {}) as { error?: { message?: unknown; code?: unknown; error_subcode?: unknown } }).error ?? {};
  const code = typeof e.code === "number" ? e.code : undefined;
  const sub = typeof e.error_subcode === "number" ? e.error_subcode : undefined;
  const msg = typeof e.message === "string" && e.message ? e.message : `Facebook answered ${status}`;
  if ((code !== undefined && EXPIRED_CODES.has(code)) || (sub !== undefined && EXPIRED_SUBCODES.has(sub))) return new MetaTokenExpired(msg);
  if (isPermission(code)) return new MetaPermissionDenied(msg);
  const retryable = code !== undefined ? TEMPORARY_CODES.has(code) || status >= 500 : status >= 500 || status === 429;
  return new ChannelError(`${msg} (Facebook)`, retryable, code !== undefined ? String(code) : undefined);
}

export async function fetchMetaLead(fetchImpl: Fetch, pageToken: string, leadgenId: string, base = GRAPH_BASE): Promise<MetaLeadData> {
  const { status, json } = await call(fetchImpl, "Facebook", `${base}/${GRAPH_VERSION}/${encodeURIComponent(leadgenId)}?fields=id,created_time,form_id,field_data`, {
    method: "GET",
    headers: { authorization: `Bearer ${pageToken}` },
  });
  if (status >= 400 || !json || typeof json !== "object") throw metaError(status, json);
  const j = json as { id?: unknown; created_time?: unknown; form_id?: unknown; field_data?: unknown };
  const fields: MetaLeadData["fields"] = [];
  for (const f of Array.isArray(j.field_data) ? (j.field_data as Array<{ name?: unknown; values?: unknown }>) : []) {
    if (typeof f?.name !== "string") continue;
    const values = Array.isArray(f.values) ? f.values.filter((v): v is string => typeof v === "string") : [];
    fields.push({ name: f.name, value: values.join(", ") });
  }
  return { id: typeof j.id === "string" ? j.id : leadgenId, createdTime: typeof j.created_time === "string" ? j.created_time : null, formId: typeof j.form_id === "string" ? j.form_id : null, fields };
}

const pick = (fields: MetaLeadData["fields"], ...names: string[]) => {
  for (const n of names) {
    const f = fields.find((x) => x.name.toLowerCase() === n && x.value.trim());
    if (f) return f.value.trim();
  }
  return null;
};
const USED = new Set(["full_name", "first_name", "last_name", "email", "phone_number", "phone"]);

/** A lead's name, phone, email and the other answers (as notes, "Question: answer" lines). */
export function leadFromFields(fields: MetaLeadData["fields"]): { name: string; phone: string | null; email: string | null; notes: string | null } {
  const first = pick(fields, "first_name");
  const last = pick(fields, "last_name");
  const email = pick(fields, "email");
  const phone = pick(fields, "phone_number", "phone");
  const name = pick(fields, "full_name") ?? ([first, last].filter(Boolean).join(" ") || email || phone || "Facebook lead");
  const rest = fields.filter((f) => !USED.has(f.name.toLowerCase()) && f.value.trim()).map((f) => `${f.name.replace(/_/g, " ")}: ${f.value.trim()}`);
  return {
    name: name.slice(0, 120),
    phone: phone ? phone.slice(0, 40) : null,
    email: email && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ? email.toLowerCase().slice(0, 254) : null,
    notes: rest.length ? rest.join("\n").slice(0, 4000) : null,
  };
}
