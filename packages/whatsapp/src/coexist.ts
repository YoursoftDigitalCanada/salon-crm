// Coexistence (PLAN.md §2N "coexistence onboarding"; review log #73): a salon keeps using the WhatsApp Business app on
// the number it connects. From Meta's docs read 2026-12-08 (…/whatsapp/embedded-signup/onboarding-business-app-users,
// …/webhooks/reference/smb_message_echoes, …/history, …/smb_app_state_sync):
// - Embedded Signup with extras.featureType "whatsapp_business_app_onboarding" ends with the event
//   FINISH_WHATSAPP_BUSINESS_APP_ONBOARDING; the number is already registered, so the register step is skipped;
// - within 24 hours, once each: POST /<PHONE_NUMBER_ID>/smb_app_data { messaging_product: "whatsapp", sync_type:
//   "smb_app_state_sync" } (contacts), then { sync_type: "history" } (up to 180 days of 1:1 chats) → { request_id };
// - webhooks: smb_message_echoes (what the business sends from the app), history (past chats, in phases and chunks,
//   with progress 0-100; error 2593109 when the business turned history sharing off), smb_app_state_sync (contacts
//   added, edited or removed in the app), account_update (PARTNER_REMOVED etc. when the business disconnects in the app).
import type { Fetch } from "@salon/channels";
import { GRAPH_BASE, graph, graphError } from "./cloud";

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const when = (v: unknown) => new Date(Number(v) * 1000 || Date.now());
const plus = (n: string | null) => (n ? (n.startsWith("+") ? n : `+${n}`) : null);

/** Starts the one-time copy of the app's contacts or chat history. Meta's request id, kept for its support. */
export async function waSyncAppData(fetchImpl: Fetch, token: string, phoneNumberId: string, syncType: "smb_app_state_sync" | "history", base = GRAPH_BASE): Promise<string> {
  const j = await graph(fetchImpl, token, "POST", `${encodeURIComponent(phoneNumberId)}/smb_app_data`, { messaging_product: "whatsapp", sync_type: syncType }, base);
  if (typeof j.request_id !== "string") throw graphError(200, { error: { message: "Meta didn't accept the sync request" } });
  return j.request_id;
}

/** What a message says, as words: its text, a caption, or what it is. */
function words(m: Obj, type: string): string | null {
  if (type === "text") return str(obj(m.text).body);
  const media = obj(m[type]);
  return str(media.caption) ?? str(media.filename) ?? null;
}

/** A message the business sent from the WhatsApp Business app (or an edit or deletion of one). */
export interface WaEcho {
  kind: "echo";
  phoneNumberId: string;
  id: string;
  /** The client's number in E.164, when Meta gives it; else their business-scoped user id. */
  to: string | null;
  toUserId: string | null;
  at: Date;
  type: string;
  text: string | null;
  /** An edit or a deletion: the message it changes. */
  original: string | null;
}

/** A chunk of the app's chat history. */
export interface WaHistory {
  kind: "history";
  phoneNumberId: string;
  /** 0-100; 100 = all of it. Null when not given. */
  progress: number | null;
  /** The business turned history sharing off in the app (error 2593109). */
  declined: boolean;
  threads: Array<{
    wa: string | null;
    userId: string | null;
    messages: Array<{ id: string; fromBusiness: boolean; at: Date; type: string; text: string | null; status: string | null }>;
  }>;
}

/** Contacts added, edited (as "add") or removed in the app. */
export interface WaContactSync {
  kind: "contacts";
  phoneNumberId: string;
  contacts: Array<{ action: "add" | "remove"; phone: string | null; userId: string | null; name: string | null; firstName: string | null; at: Date }>;
}

/** The account changed: the business disconnected in the app (PARTNER_REMOVED), was offboarded, or came back. */
export interface WaAccountEvent {
  kind: "account";
  wabaId: string;
  event: string;
  reason: string | null;
}

export type WaCoexistEvent = WaEcho | WaHistory | WaContactSync | WaAccountEvent;

/** The coexistence webhook fields, or null for any other field. */
export function waParseCoexist(field: unknown, entry: unknown, value: unknown): WaCoexistEvent[] | null {
  const v = obj(value);
  const phoneNumberId = str(obj(v.metadata).phone_number_id);
  if (field === "account_update") {
    const wabaId = str(obj(entry).id);
    const event = str(v.event);
    return wabaId && event ? [{ kind: "account", wabaId, event, reason: str(obj(v.disconnection_info).reason) }] : [];
  }
  if (field === "smb_message_echoes") {
    if (!phoneNumberId) return [];
    const out: WaEcho[] = [];
    for (const raw of arr(v.message_echoes)) {
      const m = obj(raw);
      const id = str(m.id);
      const type = str(m.type) ?? "unknown";
      if (!id) continue;
      const original = str(obj(m[type]).original_message_id);
      const edited = type === "edit" ? obj(obj(m.edit).message) : null;
      out.push({
        kind: "echo",
        phoneNumberId,
        id,
        to: plus(str(m.to)),
        toUserId: str(m.to_user_id),
        at: when(m.timestamp),
        type,
        text: edited ? words(edited, str(edited.type) ?? "text") : words(m, type),
        original,
      });
    }
    return out;
  }
  if (field === "history") {
    if (!phoneNumberId) return [];
    const out: WaHistory[] = [];
    for (const raw of arr(v.history)) {
      const h = obj(raw);
      if (arr(h.errors).some((e) => obj(e).code === 2593109)) {
        out.push({ kind: "history", phoneNumberId, progress: null, declined: true, threads: [] });
        continue;
      }
      const p = Number(obj(h.metadata).progress);
      out.push({
        kind: "history",
        phoneNumberId,
        progress: Number.isFinite(p) ? Math.max(0, Math.min(100, p)) : null,
        declined: false,
        threads: arr(h.threads).map((t0) => {
          const t = obj(t0);
          const ctx = obj(t.context);
          return {
            wa: plus(str(ctx.wa_id)),
            userId: str(ctx.user_id),
            messages: arr(t.messages)
              .map(obj)
              .filter((m) => str(m.id))
              .map((m) => {
                const type = str(m.type) ?? "unknown";
                // A message from the client carries from_user_id; one from the business doesn't.
                return { id: str(m.id)!, fromBusiness: !str(m.from_user_id), at: when(m.timestamp), type, text: words(m, type), status: str(obj(m.history_context).status) };
              }),
          };
        }),
      });
    }
    return out;
  }
  if (field === "smb_app_state_sync") {
    if (!phoneNumberId) return [];
    const contacts: WaContactSync["contacts"] = [];
    for (const raw of arr(v.state_sync)) {
      const s = obj(raw);
      if (s.type !== "contact") continue;
      const c = obj(s.contact);
      const action = s.action === "remove" ? "remove" : s.action === "add" ? "add" : null;
      if (!action) continue;
      contacts.push({ action, phone: plus(str(c.phone_number)), userId: str(c.user_id), name: str(c.full_name), firstName: str(c.first_name), at: when(obj(s.metadata).timestamp) });
    }
    return [{ kind: "contacts", phoneNumberId, contacts }];
  }
  return null;
}
