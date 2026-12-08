// WhatsApp webhooks, from Meta's reference, read 2026-12-08 (PLAN.md review log #53):
// - verification: Meta GETs ?hub.mode=subscribe&hub.challenge=…&hub.verify_token=…; answer 200 with the challenge
//   only when the token is ours (…/whatsapp/webhooks/create-webhook-endpoint);
// - every POST carries `X-Hub-Signature-256: sha256=<hex>`, an HMAC-SHA256 of the raw body keyed by the app secret;
// - the `messages` field: entry[].changes[].value has metadata.phone_number_id (which salon), and either `messages`
//   (from a client: from, id, timestamp, type, text.body / interactive.button_reply / button) or `statuses`
//   (sent, delivered, read, failed with errors[]) (…/whatsapp/webhooks/reference/messages).
import { createHmac, timingSafeEqual } from "node:crypto";
import { type WaOrder, waParseOrder } from "./catalog";
import { type WaCoexistEvent, waParseCoexist } from "./coexist";

/** The GET handshake: the challenge to echo back, or null when the request isn't Meta's with our verify token. */
export function waVerifyChallenge(query: Record<string, unknown>, verifyToken: string): string | null {
  if (!verifyToken) return null;
  const mode = query["hub.mode"];
  const token = query["hub.verify_token"];
  const challenge = query["hub.challenge"];
  if (mode !== "subscribe" || typeof token !== "string" || typeof challenge !== "string" || !challenge) return null;
  const a = Buffer.from(token);
  const b = Buffer.from(verifyToken);
  return a.length === b.length && timingSafeEqual(a, b) ? challenge : null;
}

/** Checks X-Hub-Signature-256 against the raw body (the exact bytes Meta sent, before any JSON parsing). */
export function waVerifySignature(appSecret: string, rawBody: string | Buffer, header: string | null | undefined): boolean {
  if (!appSecret || !header || !header.startsWith("sha256=")) return false;
  const given = Buffer.from(header.slice(7), "hex");
  const want = createHmac("sha256", appSecret).update(rawBody).digest();
  return given.length === want.length && timingSafeEqual(given, want);
}

export interface WaIncoming {
  kind: "message";
  phoneNumberId: string;
  /** The client's number in E.164 ("+16505551234"), when Meta gives it (a user with a username may hide it). */
  from: string | null;
  /** Meta's business-scoped user id: always present, the stable way to know the client. */
  userId: string | null;
  name: string | null;
  id: string;
  at: Date;
  type: string;
  /** What the client wrote, or the title of the button they tapped. */
  text: string | null;
  /** The id (interactive reply) or payload (template quick reply) of a tapped button. */
  buttonId: string | null;
  /** The message they replied to, if any. */
  contextId: string | null;
  /** A photo, video, voice note, file or sticker: Meta's media id (downloaded with the Media API) and what it is. */
  media: WaMedia | null;
  /** A completed Flow (interactive `nfm_reply`): its `response_json`, the endpoint's final params (flow_token first). */
  flowReply?: Record<string, unknown>;
  /** An order from the salon's catalog (type "order", review log #72). */
  order?: WaOrder;
}

export interface WaMedia {
  id: string;
  mimeType: string | null;
  /** A document's file name. */
  filename: string | null;
  /** An audio message recorded in WhatsApp (a voice note). */
  voice: boolean;
}

const MEDIA_TYPES = ["image", "video", "audio", "document", "sticker"] as const;

export interface WaStatus {
  kind: "status";
  phoneNumberId: string;
  id: string;
  status: "sent" | "delivered" | "read" | "failed";
  at: Date;
  error: { code: number; title: string } | null;
  /**
   * Meta's pricing for this message (statuses[].pricing; sent once, on "sent" or on "delivered"/"read"): `type` is
   * regular (charged) or free_customer_service / free_entry_point / free_group_customer_service; `category` is
   * Meta's (marketing, marketing_lite, utility, authentication, authentication-international, service, ...).
   */
  pricing: { category: string; type: string; model: string | null } | null;
}

/** A template's status changed (field message_template_status_update): approved, rejected, paused… */
export interface WaTemplateEvent {
  kind: "template";
  /** The salon's WABA (entry.id). */
  wabaId: string;
  /** Meta's id, or null when it came as a JSON number too large to read exactly (then name + language find it). */
  templateId: string | null;
  name: string | null;
  language: string | null;
  /** Meta's event: APPROVED, REJECTED, PAUSED, DISABLED… */
  event: string;
  /** Why, when rejected: Meta's reason, with its explanation when it gives one. */
  reason: string | null;
}

/**
 * The number's messaging limit or throughput changed (field phone_number_quality_update, review log #70). Meta's shape:
 * display_phone_number, event (ONBOARDING, THROUGHPUT_UPGRADE…), current_limit / old_limit (to be removed) and
 * max_daily_conversations_per_business, each TIER_50 … TIER_UNLIMITED.
 */
export interface WaQualityEvent {
  kind: "quality";
  wabaId: string;
  displayNumber: string | null;
  event: string | null;
  /** The new limit: max_daily_conversations_per_business, else current_limit. */
  limit: string | null;
}

/**
 * A user stopped or resumed marketing messages from the business in WhatsApp itself (the "Stop promotions" choice;
 * field user_preferences, category marketing_messages, value stop | resume; Meta's webhooks reference, read
 * 2026-12-09). `address` is "+" and the wa_id, else the user id when the number is hidden.
 */
export interface WaPreferenceEvent {
  kind: "preference";
  phoneNumberId: string;
  address: string;
  value: "stop" | "resume";
  at: Date;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const when = (v: unknown) => new Date(Number(v) * 1000 || Date.now());

/** Reads a webhook body into incoming messages and statuses; anything else (other fields, unknown shapes) is skipped. */
function pricingOf(raw: unknown): WaStatus["pricing"] {
  const p = obj(raw);
  const category = str(p.category);
  // Older payloads have only `billable`: true is a regular (charged) message.
  const type = str(p.type) ?? (p.billable === true ? "regular" : p.billable === false ? "free_customer_service" : null);
  return category && type ? { category, type, model: str(p.pricing_model) } : null;
}

export type WaWebhookItem = WaIncoming | WaStatus | WaTemplateEvent | WaQualityEvent | WaCoexistEvent | WaPreferenceEvent;

export function waParseWebhook(body: unknown): WaWebhookItem[] {
  const root = obj(body);
  if (root.object !== "whatsapp_business_account") return [];
  const out: WaWebhookItem[] = [];
  for (const entry of arr(root.entry)) {
    for (const change of arr(obj(entry).changes)) {
      const c = obj(change);
      // Coexistence with the WhatsApp Business app (review log #73).
      const coexist = waParseCoexist(c.field, entry, c.value);
      if (coexist) {
        out.push(...coexist);
        continue;
      }
      if (c.field === "phone_number_quality_update") {
        const v = obj(c.value);
        const wabaId = str(obj(entry).id);
        const limit = str(v.max_daily_conversations_per_business) ?? str(v.current_limit);
        if (wabaId && limit) out.push({ kind: "quality", wabaId, displayNumber: str(v.display_phone_number), event: str(v.event), limit });
        continue;
      }
      if (c.field === "message_template_status_update") {
        const v = obj(c.value);
        const wabaId = str(obj(entry).id);
        const id = v.message_template_id;
        const event = str(v.event);
        if (!wabaId || (typeof id !== "number" && typeof id !== "string") || !event) continue;
        // A number past 2^53 was rounded by JSON.parse: not trusted (name + language are unique on the account).
        const templateId = typeof id === "string" ? id : Number.isSafeInteger(id) ? String(id) : null;
        const name = str(v.message_template_name);
        const language = str(v.message_template_language);
        if (!templateId && !(name && language)) continue;
        const info = obj(v.rejection_info);
        const why = [str(v.reason), str(info.reason)].filter((x): x is string => Boolean(x) && x !== "NONE");
        out.push({
          kind: "template",
          wabaId,
          templateId,
          name,
          language,
          event,
          reason: why.length ? why.join(": ") : null,
        });
        continue;
      }
      if (c.field === "user_preferences") {
        const v = obj(c.value);
        const phoneNumberId = str(obj(v.metadata).phone_number_id);
        if (!phoneNumberId) continue;
        for (const raw of arr(v.user_preferences)) {
          const p = obj(raw);
          const value = p.value;
          if (p.category !== "marketing_messages" || (value !== "stop" && value !== "resume")) continue;
          const waId = str(p.wa_id);
          const address = waId ? `+${waId.replace(/^\+/, "")}` : str(p.user_id);
          if (address) out.push({ kind: "preference", phoneNumberId, address, value, at: when(p.timestamp) });
        }
        continue;
      }
      if (c.field !== "messages") continue;
      const value = obj(c.value);
      const phoneNumberId = str(obj(value.metadata).phone_number_id);
      if (!phoneNumberId) continue;
      const contacts = arr(value.contacts).map(obj);
      for (const raw of arr(value.messages)) {
        const m = obj(raw);
        const id = str(m.id);
        if (!id) continue;
        const from = str(m.from);
        const userId = str(m.from_user_id);
        const contact = contacts.find((k) => (from && k.wa_id === from) || (userId && k.user_id === userId)) ?? contacts[0] ?? {};
        const type = str(m.type) ?? "unknown";
        let text: string | null = null;
        let buttonId: string | null = null;
        let media: WaMedia | null = null;
        let flowReply: Record<string, unknown> | undefined;
        let order: WaOrder | null = null;
        if ((MEDIA_TYPES as readonly string[]).includes(type)) {
          // Meta's image / video / audio / document / sticker webhooks: { id, mime_type, caption?, filename?, voice? }.
          const a = obj(m[type]);
          text = str(a.caption);
          const mediaId = str(a.id);
          if (mediaId) media = { id: mediaId, mimeType: str(a.mime_type), filename: str(a.filename), voice: a.voice === true };
        } else if (type === "interactive" && obj(m.interactive).type === "nfm_reply") {
          // Meta's "Flow response message webhook": interactive.nfm_reply { name: "flow", body: "Sent", response_json }.
          try {
            const parsed = JSON.parse(str(obj(obj(m.interactive).nfm_reply).response_json) ?? "null") as unknown;
            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) flowReply = parsed as Record<string, unknown>;
          } catch {
            flowReply = undefined;
          }
        } else if (type === "location") {
          // { latitude, longitude, name?, address?, url? }: the place as words, else its coordinates.
          const l = obj(m.location);
          const words = [str(l.name), str(l.address)].filter(Boolean).join(", ");
          const lat = typeof l.latitude === "number" ? l.latitude : null;
          const lng = typeof l.longitude === "number" ? l.longitude : null;
          text = words || (lat !== null && lng !== null ? `${lat}, ${lng}` : null);
        } else if (type === "order") {
          order = waParseOrder(m.order);
          text = order?.text ?? null;
        } else if (type === "text") text = str(obj(m.text).body);
        else if (type === "interactive") {
          const i = obj(m.interactive);
          const reply = obj(i.button_reply ?? i.list_reply);
          text = str(reply.title);
          buttonId = str(reply.id);
        } else if (type === "button") {
          const b = obj(m.button);
          text = str(b.text);
          buttonId = str(b.payload);
        }
        out.push({
          kind: "message",
          phoneNumberId,
          from: from ? `+${from.replace(/^\+/, "")}` : null,
          userId: userId ?? str(contact.user_id),
          name: str(obj(contact.profile).name),
          id,
          at: when(m.timestamp),
          type,
          text,
          buttonId,
          contextId: str(obj(m.context).id),
          media,
          ...(flowReply ? { flowReply } : {}),
          ...(order ? { order } : {}),
        });
      }
      for (const raw of arr(value.statuses)) {
        const s = obj(raw);
        const id = str(s.id);
        const status = s.status;
        if (!id || (status !== "sent" && status !== "delivered" && status !== "read" && status !== "failed")) continue;
        const e = obj(arr(s.errors)[0]);
        out.push({
          kind: "status",
          phoneNumberId,
          id,
          status,
          at: when(s.timestamp),
          error: status === "failed" ? { code: typeof e.code === "number" ? e.code : 0, title: str(e.title) ?? str(e.message) ?? "Failed" } : null,
          pricing: pricingOf(s.pricing),
        });
      }
    }
  }
  return out;
}
