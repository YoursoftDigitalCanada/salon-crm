// Phase 11: what the salon's WhatsApp messages cost (PLAN.md §2I "cost tracking"; review log #71). Each message's
// pricing comes on Meta's status webhook (statuses[].pricing: category, and type "regular" when charged or free_* when
// not) and is kept once per message; what Meta actually charged comes from the account's pricing_analytics, per UTC
// day, category and type, in the account's currency, read every hour. No rates are kept by us. CHANNELS_MODE=fake
// plays Meta.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { encrypt } from "../src/common/crypto";
import type { Env } from "../src/env";
import { ENV } from "../src/infra/infra.module";
import { WaCostsService } from "../src/modules/whatsapp/wa-costs.service";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const APP_SECRET = "fake-meta-app-secret-for-tests";
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
type Costs = { days: number; currency: string | null; syncedAt: string | null; totalCost: number; categories: Array<{ category: string; sent: number; charged: number; free: number; cost: number }> };

async function waSalon(): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const statuses = (s: WaSalon, list: Array<Record<string, unknown>>) => {
  const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, statuses: list } }] }] });
  return h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, payload });
};
const ts = () => String(Math.floor(Date.now() / 1000));
const costs = async (s: Salon) => (await call(h, "GET", "/whatsapp/costs", { token: s.token })).body as Costs;
const of = (c: Costs, category: string) => c.categories.find((x) => x.category === category)!;

describe("WhatsApp message costs", () => {
  it("keeps each priced message once, charged or free, linked to the message it was", async () => {
    const s = await waSalon();
    const [log] = await q(
      "INSERT INTO notification_log (tenant_id, event, channel, recipient, status, sent_at, dedupe_key, provider_id) VALUES ($1, 'campaign', 'whatsapp', '+919876543210', 'sent', now(), $2, 'wamid.cost.1') RETURNING id",
      [s.tenantId, `cost-test:${s.tenantId}`],
    );
    const before = await costs(s);
    expect(before).toMatchObject({ days: 30, currency: null, syncedAt: null, totalCost: 0 });
    expect(before.categories.map((c) => c.category)).toEqual(["marketing", "utility", "authentication", "service"]);

    const r = await statuses(s, [
      { id: "wamid.cost.1", status: "sent", timestamp: ts(), recipient_id: "919876543210", pricing: { billable: true, pricing_model: "PMP", type: "regular", category: "marketing" } },
      { id: "wamid.cost.2", status: "delivered", timestamp: ts(), pricing: { billable: false, pricing_model: "PMP", type: "free_customer_service", category: "service" } },
      { id: "wamid.cost.3", status: "delivered", timestamp: ts(), pricing: { billable: true, pricing_model: "PMP", type: "regular", category: "utility" } },
      { id: "wamid.cost.4", status: "delivered", timestamp: ts(), pricing: { billable: true, pricing_model: "PMP", type: "regular", category: "marketing_lite" } },
      // A category we don't know is skipped, not guessed.
      { id: "wamid.cost.5", status: "delivered", timestamp: ts(), pricing: { pricing_model: "PMP", type: "regular", category: "brand_new" } },
      // No pricing: nothing to keep.
      { id: "wamid.cost.6", status: "read", timestamp: ts() },
    ]);
    expect(r.statusCode).toBe(200);
    // Meta sends a status again: still one row.
    await statuses(s, [{ id: "wamid.cost.1", status: "delivered", timestamp: ts(), pricing: { billable: true, pricing_model: "PMP", type: "regular", category: "marketing" } }]);

    const rows = await q("SELECT provider_message_id, category, meta_category, pricing_type, billable, notification_id, recipient FROM wa_message_costs WHERE tenant_id = $1 ORDER BY provider_message_id", [s.tenantId]);
    expect(rows).toEqual([
      { provider_message_id: "wamid.cost.1", category: "marketing", meta_category: "marketing", pricing_type: "regular", billable: true, notification_id: log.id, recipient: "+919876543210" },
      { provider_message_id: "wamid.cost.2", category: "service", meta_category: "service", pricing_type: "free_customer_service", billable: false, notification_id: null, recipient: null },
      { provider_message_id: "wamid.cost.3", category: "utility", meta_category: "utility", pricing_type: "regular", billable: true, notification_id: null, recipient: null },
      { provider_message_id: "wamid.cost.4", category: "marketing", meta_category: "marketing_lite", pricing_type: "regular", billable: true, notification_id: null, recipient: null },
    ]);
    // The status still moved the message on.
    expect((await q("SELECT status FROM notification_log WHERE id = $1", [log.id]))[0].status).toBe("delivered");

    const c = await costs(s);
    expect(of(c, "marketing")).toEqual({ category: "marketing", sent: 2, charged: 2, free: 0, cost: 0 });
    expect(of(c, "service")).toEqual({ category: "service", sent: 1, charged: 0, free: 1, cost: 0 });
    expect(of(c, "utility")).toMatchObject({ sent: 1, charged: 1 });
    expect(of(c, "authentication")).toMatchObject({ sent: 0 });

    // Another salon sees none of it.
    const other = await waSalon();
    expect((await costs(other)).categories.every((x) => x.sent === 0)).toBe(true);
    expect((await call(h, "GET", "/whatsapp/costs?days=91", { token: s.token })).status).toBe(400);
  });

  it("reads Meta's daily charges and currency, adding countries up, and reads the last days again each hour", async () => {
    const s = await waSalon();
    const today = new Date().toISOString().slice(0, 10);
    const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
    const long = new Date(Date.now() - 10 * 86_400_000).toISOString().slice(0, 10);
    const set = (points: Array<Record<string, unknown>>) => call(h, "POST", "/dev/whatsapp/pricing", { origin: null, body: { wabaId: s.wabaId, currency: "INR", points } });

    const r = await set([
      { day: yesterday, country: "IN", category: "MARKETING", type: "REGULAR", volume: 3, cost: 2.5806 },
      { day: yesterday, country: "AE", category: "MARKETING", type: "REGULAR", volume: 1, cost: 3.1 },
      { day: today, category: "UTILITY", type: "REGULAR", volume: 2, cost: 0.23 },
      { day: today, category: "SERVICE", type: "FREE_CUSTOMER_SERVICE", volume: 4, cost: 0 },
      // Outside the 3 days asked for: not read.
      { day: long, category: "MARKETING", type: "REGULAR", volume: 9, cost: 99 },
    ]);
    expect(r.status).toBe(200);
    expect(r.body.synced).toBeGreaterThanOrEqual(1);
    const days = await q("SELECT to_char(day, 'YYYY-MM-DD') AS day, category, pricing_type, volume, cost::text, currency FROM wa_cost_days WHERE tenant_id = $1 ORDER BY day, category", [s.tenantId]);
    expect(days).toEqual([
      { day: yesterday, category: "MARKETING", pricing_type: "REGULAR", volume: 4, cost: "5.6806", currency: "INR" },
      { day: today, category: "SERVICE", pricing_type: "FREE_CUSTOMER_SERVICE", volume: 4, cost: "0.0000", currency: "INR" },
      { day: today, category: "UTILITY", pricing_type: "REGULAR", volume: 2, cost: "0.2300", currency: "INR" },
    ]);
    let c = await costs(s);
    expect(c).toMatchObject({ currency: "INR", totalCost: 5.9106 });
    expect(c.syncedAt).not.toBeNull();
    expect(of(c, "marketing").cost).toBe(5.6806);
    expect(of(c, "utility").cost).toBe(0.23);

    // Meta's numbers for today grow: the next hour's read replaces them, nothing is counted twice.
    await set([{ day: today, category: "UTILITY", type: "REGULAR", volume: 5, cost: 0.575 }]);
    c = await costs(s);
    expect(of(c, "utility").cost).toBe(0.575);
    expect((await q("SELECT count(*)::int AS n FROM wa_cost_days WHERE tenant_id = $1 AND day = $2::date AND category = 'UTILITY'", [s.tenantId, today]))[0].n).toBe(1);
  });

  it("goes on with the other salons when one can't be read, and skips salons without WhatsApp", async () => {
    const svc = h.app.get(WaCostsService);
    const plain = await salonIn(h);
    expect(await svc.sync(plain.tenantId)).toBe(false);
    // Meta refuses this one's token: the error is its own, and the hourly run still reads the others.
    const ok = await waSalon();
    const broken = await waSalon();
    const env = h.app.get<Env>(ENV);
    await q("UPDATE wa_accounts SET access_token_enc = $2 WHERE tenant_id = $1", [broken.tenantId, encrypt(env.ENCRYPTION_KEY, JSON.stringify({ token: "EAAnot-known" }))]);
    await expect(svc.sync(broken.tenantId)).rejects.toThrow();
    await call(h, "POST", "/dev/whatsapp/pricing", { origin: null, body: { wabaId: ok.wabaId, currency: "USD", points: [{ day: new Date().toISOString().slice(0, 10), category: "AUTHENTICATION", type: "REGULAR", volume: 1, cost: 0.0135 }] } });
    expect(of(await costs(ok), "authentication").cost).toBe(0.0135);
    expect((await costs(ok)).currency).toBe("USD");
  });
});
