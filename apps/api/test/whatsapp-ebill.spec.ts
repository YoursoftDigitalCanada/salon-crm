// Phase 11 e-bill (PLAN.md §2I "e-bill PDF on every sale", review log #58): the receipt template goes to Meta with an
// example PDF at the top (a sample bill, uploaded with Meta's Resumable Upload API); once approved, every paid sale
// sends it to a client who said yes to WhatsApp, the bill's PDF attached by its signed link. Once per sale; nothing
// without the opt-in or the approved template. When WhatsApp fails, the bill goes by email (acceptance #17).
// CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9198${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
type Sent = { method: string; account: string; body: Record<string, unknown> };
type WaSalon = Salon & { wabaId: string; phoneNumberId: string };
const calls = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=whatsapp&account=${account}`)).body as { data: Sent[] }).data.reverse();
const sell = (s: Salon, body: Record<string, unknown>) => call(h, "POST", "/sales", { token: s.token, body });
const cut = (s: Salon) => ({ type: "service", refId: s.svc.cut, staffId: s.staff[0] });
/** A paid sale of one cut: its total is read from the same sale left open, so tax settings don't matter here. */
async function paidSale(s: Salon, clientId: string) {
  const open = await sell(s, { clientId, items: [cut(s)] });
  if (open.status !== 201) throw new Error(`sale: ${open.status} ${JSON.stringify(open.body)}`);
  return sell(s, { clientId, items: [cut(s)], payments: [{ method: "card", amount: open.body.total as string }] });
}
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function waSalon(approve = true): Promise<WaSalon> {
  const s = await salonIn(h);
  const su = (await call(h, "POST", "/dev/whatsapp/signup", { origin: null, body: {} })).body as { code: string; wabaId: string; phoneNumberId: string };
  expect((await call(h, "POST", "/whatsapp/embedded-signup", { token: s.token, body: su })).status).toBe(200);
  if (approve) {
    expect((await call(h, "POST", "/whatsapp/templates/payment_receipt/submit?locale=en", { token: s.token })).status).toBe(200);
    expect((await call(h, "POST", "/dev/whatsapp/template-review", { origin: null, body: { wabaId: su.wabaId, name: "payment_receipt_v1", language: "en", event: "APPROVED" } })).status).toBe(200);
  }
  return { ...s, wabaId: su.wabaId, phoneNumberId: su.phoneNumberId };
}
const logOf = (s: Salon, clientId: string) =>
  q("SELECT event, channel, recipient, status, dedupe_key, payload FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event = 'payment_receipt' ORDER BY created_at", [s.tenantId, clientId]) as Promise<
    { event: string; channel: string; recipient: string; status: string; dedupe_key: string; payload: Record<string, unknown> }[]
  >;
async function settled(s: Salon, clientId: string) {
  for (let i = 0; i < 100 && (await logOf(s, clientId)).some((l) => l.status === "queued"); i++) await new Promise((r) => setTimeout(r, 50));
  return logOf(s, clientId);
}

describe("WhatsApp e-bill", () => {
  it("the receipt template goes to Meta with a sample bill PDF uploaded as its header example", async () => {
    const s = await waSalon(false);
    expect((await call(h, "POST", "/whatsapp/templates/payment_receipt/submit?locale=en", { token: s.token })).status).toBe(200);
    const created = (await calls(s.wabaId)).filter((c) => c.method === "message_templates").at(-1)!;
    const components = created.body.components as Array<Record<string, unknown>>;
    expect(components[0]).toMatchObject({ type: "HEADER", format: "DOCUMENT", example: { header_handle: [expect.stringMatching(/^4::/)] } });
    expect(components[1]).toMatchObject({ type: "BODY" });
    // The upload: a PDF (the stand-in checks its first bytes), named as a sample.
    const all = ((await call(h, "GET", "/dev/channels?provider=whatsapp")).body as { data: Sent[] }).data;
    const up = all.find((c) => c.method === "upload" && c.body.file_name === "receipt-sample.pdf");
    expect(up?.body).toMatchObject({ file_type: "application/pdf" });
    expect(Number(up?.body.file_length)).toBeGreaterThan(500);
  });

  it("a paid sale sends the approved template with the bill attached, once; the link opens the PDF", async () => {
    const s = await waSalon();
    const mobile = phone();
    const c = await client(s, { phone: mobile, optInWhatsapp: true });
    const sale = await paidSale(s, c);
    expect(sale.status).toBe(201);
    const [log, ...more] = await settled(s, c);
    expect(more).toEqual([]);
    expect(log).toMatchObject({ channel: "whatsapp", recipient: mobile, status: "sent", dedupe_key: `payment_receipt:${sale.body.id}:whatsapp` });
    const msg = (await calls(s.phoneNumberId)).filter((x) => x.method === "messages").at(-1)!;
    expect(msg.body).toMatchObject({ to: mobile.slice(1), type: "template", template: { name: "payment_receipt_v1", language: { code: "en" } } });
    const comps = (msg.body.template as { components: Array<{ type: string; parameters: Array<Record<string, unknown>> }> }).components;
    const header = comps.find((x) => x.type === "header")!;
    const doc = header.parameters[0]!.document as { link: string; filename: string };
    expect(doc.filename).toBe(`${sale.body.invoiceNo as string}.pdf`.replace(/\//g, "-"));
    expect(comps.find((x) => x.type === "body")!.parameters.map((p) => p.text)).toContain(sale.body.invoiceNo);
    // Meta fetches the PDF from the signed link, without signing in.
    const u = new URL(doc.link);
    const pdf = await h.app.inject({ method: "GET", url: `${u.pathname}${u.search}` });
    expect(pdf.statusCode).toBe(200);
    expect(pdf.headers["content-type"]).toContain("application/pdf");
    expect(pdf.rawPayload.subarray(0, 5).toString()).toBe("%PDF-");
  });

  it("an open sale sends when it is paid in full; never twice", async () => {
    const s = await waSalon();
    const c = await client(s, { phone: phone(), optInWhatsapp: true });
    const open = await sell(s, { clientId: c, items: [cut(s)], payments: [{ method: "cash", amount: "65" }] });
    expect(open.status).toBe(201);
    expect(open.body.status).not.toBe("paid");
    expect(await settled(s, c)).toEqual([]);
    const rest = (Number(open.body.total) - 65).toFixed(2);
    expect((await call(h, "POST", `/sales/${open.body.id}/payments`, { token: s.token, body: { payments: [{ method: "card", amount: rest }] } })).status).toBeLessThan(300);
    expect((await settled(s, c)).map((l) => l.status)).toEqual(["sent"]);
  });

  // Phase 17 (QA C): a client the WhatsApp e-bill can't reach gets it by email when they have one (noPhone); without an
  // email (noOptIn) or without an approved template (pending) nothing is sent.
  it("no WhatsApp e-bill without the client's opt-in, a phone or an approved template (email when there is one)", async () => {
    const s = await waSalon();
    const noOptIn = await client(s, { phone: phone() });
    const email = `e${Date.now()}@example.com`;
    const noPhone = await client(s, { optInWhatsapp: true, email });
    for (const c of [noOptIn, noPhone]) expect((await paidSale(s, c)).status).toBe(201);
    const pending = await waSalon(false);
    const c3 = await client(pending, { phone: phone(), optInWhatsapp: true });
    expect((await paidSale(pending, c3)).status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    for (const [salon, c] of [[s, noOptIn], [pending, c3]] as const) expect(await logOf(salon, c)).toEqual([]);
    expect((await logOf(s, noPhone)).map((l) => [l.channel, l.recipient])).toEqual([["email", email]]);
  });

  /** Meta reports a message it couldn't deliver, signed as Meta signs its webhook. */
  async function undelivered(s: WaSalon, wamid: string) {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: s.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: s.phoneNumberId }, statuses: [{ id: wamid, status: "failed", timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: "1", errors: [{ code: 131026, title: "Message undeliverable" }] }] } }] }],
    });
    const r = await h.app.inject({ method: "POST", url: "/api/v1/hooks/whatsapp", headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", "fake-meta-app-secret-for-tests").update(payload).digest("hex")}` }, payload });
    expect(r.statusCode).toBe(200);
  }

  it("Meta can't deliver the e-bill: it goes by email with the PDF link, once, in the salon's email text", async () => {
    const s = await waSalon();
    const email = `bill${Date.now()}@example.com`;
    const c = await client(s, { phone: phone(), optInWhatsapp: true, email });
    const sale = await paidSale(s, c);
    const [wa] = await settled(s, c);
    expect(wa!.status).toBe("sent");
    const [{ provider_id: wamid }] = await q("SELECT provider_id FROM notification_log WHERE tenant_id = $1 AND dedupe_key = $2", [s.tenantId, `payment_receipt:${sale.body.id}:whatsapp`]);
    await undelivered(s, wamid);
    await undelivered(s, wamid); // Meta may say it twice: one email.
    const logs = await settled(s, c);
    expect(logs.map((l) => [l.channel, l.status])).toEqual([["whatsapp", "failed"], ["email", "sent"]]);
    expect(logs[1]).toMatchObject({ recipient: email, dedupe_key: `payment_receipt:${sale.body.id}:email` });
    const mail = (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(email)}`)).body.data as { subject: string; text: string; link?: string }[];
    expect(mail).toHaveLength(1);
    expect(mail[0]!.subject).toBe(`Your receipt from ${(await q("SELECT name FROM tenants WHERE id = $1", [s.tenantId]))[0].name} — ${sale.body.invoiceNo as string}`);
    const link = /https?:\/\/\S+\/receipts\/\S+\.pdf\?key=\S+/.exec(JSON.stringify(mail[0]))![0].replace(/["\\].*$/, "");
    const pdf = await h.app.inject({ method: "GET", url: new URL(link).pathname + new URL(link).search });
    expect(pdf.statusCode).toBe(200);
  });

  it("Meta refuses the send (the salon's token was revoked): email at once; a client with no email keeps the failed row", async () => {
    const s = await waSalon();
    const email = `nowa${Date.now()}@example.com`;
    const withEmail = await client(s, { phone: phone(), optInWhatsapp: true, email });
    const without = await client(s, { phone: phone(), optInWhatsapp: true });
    // The stand-in forgets the token, so Meta answers error 190 (not retried).
    await h.redis.del(`dev:wa:signup:token:EAAfake${s.wabaId}`);
    await paidSale(s, withEmail);
    await paidSale(s, without);
    const a = await settled(s, withEmail);
    expect(a.map((l) => [l.channel, l.status])).toEqual([["whatsapp", "failed"], ["email", "sent"]]);
    expect((await call(h, "GET", `/dev/mail?to=${encodeURIComponent(email)}`)).body.data).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 200));
    expect((await settled(s, without)).map((l) => [l.channel, l.status])).toEqual([["whatsapp", "failed"]]);
  });
});
