// Phase 11 e-bill (PLAN.md §2I "e-bill PDF on every sale", review log #58): the receipt template goes to Meta with an
// example PDF at the top (a sample bill, uploaded with Meta's Resumable Upload API); once approved, every paid sale
// sends it to a client who said yes to WhatsApp, the bill's PDF attached by its signed link. Once per sale; nothing
// without the opt-in or the approved template. CHANNELS_MODE=fake plays Meta.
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

  it("nothing without the client's opt-in, a phone or an approved template", async () => {
    const s = await waSalon();
    const noOptIn = await client(s, { phone: phone() });
    const noPhone = await client(s, { optInWhatsapp: true, email: `e${Date.now()}@example.com` });
    for (const c of [noOptIn, noPhone]) expect((await paidSale(s, c)).status).toBe(201);
    const pending = await waSalon(false);
    const c3 = await client(pending, { phone: phone(), optInWhatsapp: true });
    expect((await paidSale(pending, c3)).status).toBe(201);
    await new Promise((r) => setTimeout(r, 200));
    for (const [salon, c] of [[s, noOptIn], [s, noPhone], [pending, c3]] as const) expect(await logOf(salon, c)).toEqual([]);
  });
});
