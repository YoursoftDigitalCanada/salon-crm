// CHANNELS_MODE=fake: Meta's Graph API for reading a Lead Ads lead, without the network. The API's stand-in
// (apps/api/src/modules/leads/meta-leads.fake.ts) keeps the Pages' tokens and the leads people "filled in" in Redis
// under FAKE_META_LEADS; this answers GET /<leadgen id> from there, as Meta would: a token that isn't a Page token for
// the lead's Page is refused (190), a Page whose tokens were expired (POST /dev/meta-leads/expire) too, and a lead
// set to fail N times answers 503 (code 2, "temporary") that many times first.
import type { Fetch } from "@salon/channels";
import { FAKE_META_LEADS, type FakeMetaLead } from "@salon/shared";

export interface FakeStore {
  get(key: string): Promise<string | null>;
  decr(key: string): Promise<number>;
}

const answer = (status: number, body: unknown) => ({ ok: status < 400, status, text: async () => JSON.stringify(body) });
const err = (status: number, code: number, message: string, sub?: number) => answer(status, { error: { message, type: "OAuthException", code, ...(sub ? { error_subcode: sub } : {}), fbtrace_id: "fake" } });

export function fakeMetaLeadsRead(store: FakeStore): Fetch {
  const P = FAKE_META_LEADS;
  return async (url, init) => {
    const u = new URL(url);
    if (u.hostname !== "graph.facebook.com" || (init?.method ?? "GET") !== "GET") return answer(404, {});
    const id = u.pathname.split("/").slice(2)[0] ?? "";
    const token = (init?.headers?.authorization ?? "").replace(/^Bearer /, "");
    const t = token ? await store.get(`${P}token:${token}`) : null;
    if (!t) return err(401, 190, "Invalid OAuth access token - Cannot parse access token");
    const { kind, pageId } = JSON.parse(t) as { kind: string; pageId?: string };
    if (kind !== "page" || !pageId) return err(400, 190, "A Page access token is required");
    if (await store.get(`${P}expired:${pageId}`)) return err(400, 190, "Error validating access token: Session has expired", 463);
    const raw = await store.get(`${P}lead:${id}`);
    if (!raw) return err(400, 100, `Unsupported get request. Object with ID '${id}' does not exist`);
    const lead = JSON.parse(raw) as FakeMetaLead;
    if (lead.pageId !== pageId) return err(400, 200, "Requires leads_retrieval permission for this Page");
    if (Number(await store.get(`${P}fail:${id}`)) > 0) {
      await store.decr(`${P}fail:${id}`);
      return err(503, 2, "An unexpected error has occurred. Please retry your request later.");
    }
    return answer(200, { id: lead.id, created_time: lead.created_time, form_id: lead.formId, field_data: lead.field_data });
  };
}
