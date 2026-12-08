// Message templates, from Meta's docs read 2026-12-08 (PLAN.md review log #55; …/whatsapp/templates/overview,
// …/templates/template-management, …/templates/components, …/reference/whatsapp-business-account/template-api):
// POST /{waba-id}/message_templates { name, language, category, parameter_format, components } → { id, status, category };
// GET /{waba-id}/message_templates → { data: [{ id, name, language, status, category, components }], paging: { cursors,
// next } }; DELETE /{waba-id}/message_templates?hsm_id=&name= → { success }; POST /{template-id} { components } edits one
// (only APPROVED, REJECTED or PAUSED ones). Names: lowercase letters, digits and _; unique per account and language.
import type { Fetch } from "@salon/channels";
import { graph, GRAPH_BASE } from "./cloud";

export type WaCategory = "UTILITY" | "MARKETING" | "AUTHENTICATION";

/** A template as Meta stores it (its creation format). */
export interface WaTemplateDef {
  name: string;
  /** Meta's code: "en", "en_US", "fr_CA", "pt_BR"… */
  language: string;
  category: WaCategory;
  components: Array<Record<string, unknown>>;
}

export interface WaTemplateRemote extends WaTemplateDef {
  id: string;
  status: string;
}

export const WA_TEMPLATE_NAME = /^[a-z0-9_]{1,512}$/;

/**
 * The parts of a simple template in Meta's format: a body with positional slots ({{1}}, {{2}}… and one example each),
 * then up to ten quick-reply buttons (25 characters each).
 */
export function waTemplateComponents(
  body: string,
  examples: string[],
  quickReplies: string[] = [],
  documentHandle?: string,
  extra: {
    /** Text-only, at most 60 characters (…/templates/components, "Footers"). */
    footer?: string;
    /** A link button whose URL ends in one variable, with an example for it (at most two per template; 25-character text). */
    link?: { text: string; url: string; example: string };
  } = {},
): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  // A PDF at the top (the receipt), with an uploaded example (…/templates/components, "Media headers").
  if (documentHandle) out.push({ type: "HEADER", format: "DOCUMENT", example: { header_handle: [documentHandle] } });
  out.push({ type: "BODY", text: body, ...(examples.length ? { example: { body_text: [examples] } } : {}) });
  if (extra.footer) out.push({ type: "FOOTER", text: extra.footer.slice(0, 60) });
  // Quick replies first, then the link: Meta wants each kind together.
  const buttons: Array<Record<string, unknown>> = quickReplies.map((text) => ({ type: "QUICK_REPLY", text }));
  if (extra.link) buttons.push({ type: "URL", text: extra.link.text.slice(0, 25), url: extra.link.url, example: [extra.link.example] });
  if (buttons.length) out.push({ type: "BUTTONS", buttons });
  return out;
}

/** Creates a template; Meta reviews it (usually minutes, up to 24 h). */
export async function waCreateTemplate(fetchImpl: Fetch, token: string, wabaId: string, t: WaTemplateDef, base = GRAPH_BASE): Promise<{ id: string; status: string; category: string | null }> {
  if (!WA_TEMPLATE_NAME.test(t.name)) throw new Error(`Not a WhatsApp template name: ${t.name}`);
  const j = await graph(fetchImpl, token, "POST", `${encodeURIComponent(wabaId)}/message_templates`, { ...t, parameter_format: "positional" }, base);
  if (typeof j.id !== "string" || typeof j.status !== "string") throw new Error("WhatsApp didn't return the template");
  return { id: j.id, status: j.status, category: typeof j.category === "string" ? j.category : null };
}

/** Edits one (Meta reviews it again). */
export async function waEditTemplate(fetchImpl: Fetch, token: string, templateId: string, components: WaTemplateDef["components"], base = GRAPH_BASE) {
  const j = await graph(fetchImpl, token, "POST", encodeURIComponent(templateId), { components }, base);
  if (j.success !== true) throw new Error("WhatsApp didn't confirm the edit");
}

/** Every template of the account, following Meta's pages. */
export async function waListTemplates(fetchImpl: Fetch, token: string, wabaId: string, base = GRAPH_BASE): Promise<WaTemplateRemote[]> {
  const out: WaTemplateRemote[] = [];
  let after: string | null = null;
  for (let page = 0; page < 50; page++) {
    const q = new URLSearchParams({ fields: "id,name,language,status,category,components", limit: "100" });
    if (after) q.set("after", after);
    const j = await graph(fetchImpl, token, "GET", `${encodeURIComponent(wabaId)}/message_templates?${q}`, undefined, base);
    for (const d of Array.isArray(j.data) ? (j.data as Array<Record<string, unknown>>) : []) {
      if (typeof d.id !== "string" || typeof d.name !== "string" || typeof d.language !== "string" || typeof d.status !== "string") continue;
      out.push({
        id: d.id,
        name: d.name,
        language: d.language,
        status: d.status,
        category: (typeof d.category === "string" ? d.category.toUpperCase() : "UTILITY") as WaCategory,
        components: Array.isArray(d.components) ? (d.components as Array<Record<string, unknown>>) : [],
      });
    }
    const paging = (j.paging ?? {}) as { next?: unknown; cursors?: { after?: unknown } };
    if (typeof paging.next !== "string" || typeof paging.cursors?.after !== "string") break;
    after = paging.cursors.after;
  }
  return out;
}

/** Deletes one by its id and name (Meta needs the name; the id keeps other languages of that name). */
export async function waDeleteTemplate(fetchImpl: Fetch, token: string, wabaId: string, t: { id: string; name: string }, base = GRAPH_BASE) {
  const q = new URLSearchParams({ hsm_id: t.id, name: t.name });
  const j = await graph(fetchImpl, token, "DELETE", `${encodeURIComponent(wabaId)}/message_templates?${q}`, undefined, base);
  if (j.success !== true) throw new Error("WhatsApp didn't confirm the deletion");
}

/** Our status for Meta's (template statuses and message_template_status_update events). */
export type OurTemplateStatus = "pending" | "approved" | "rejected" | "paused" | "deleted";
export function waTemplateStatus(meta: string): OurTemplateStatus | null {
  switch (meta.toUpperCase()) {
    case "APPROVED":
    case "REINSTATED":
    case "UNPAUSE":
    case "UNARCHIVED":
    case "FLAGGED": // still sendable, at risk
      return "approved";
    case "PENDING":
    case "IN_APPEAL":
    case "APPEAL_REQUESTED":
      return "pending";
    case "REJECTED":
      return "rejected";
    case "PAUSED":
    case "DISABLED":
    case "ARCHIVED":
      return "paused";
    case "DELETED":
    case "PENDING_DELETION":
      return "deleted";
    default:
      return null;
  }
}
