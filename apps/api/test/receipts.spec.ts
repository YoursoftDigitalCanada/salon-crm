// Phase 8 receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp", §8 `GET /sales/:id/receipt.pdf`,
// `POST /sales/:id/send`): the PDF on an 80 mm roll, the receipt by email (PDF attached), text message or WhatsApp (a
// signed link that opens without signing in), and Settings → Receipts (legal name, tax numbers, prefix, header, footer).
import { type Salon as Base, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+1416555${String(1000 + ((Date.now() + ++n) % 9000))}`;

type Salon = Base & { name: string; slug: string };
async function named(s: Base): Promise<Salon> {
  const [t] = await q("SELECT name, slug FROM tenants WHERE id = $1", [s.tenantId]);
  return { ...s, name: t.name, slug: t.slug };
}
async function ontario(): Promise<Salon> {
  const s = await salonIn(h, { timezone: "America/Toronto" });
  const p = await call(h, "POST", "/tax-rates/presets", { token: s.token, body: { province: "ON" } });
  if (p.status !== 200) throw new Error(`preset: ${p.status}`);
  return named(s);
}
async function client(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Mira", lastName: "Shah", phone: phone(), ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; phone: string };
}
async function sell(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/sales", { token: s.token, body: { items: [{ type: "service", refId: s.svc.cut, staffId: s.staff[0] }], payments: [{ method: "cash", amount: "565" }], ...body } });
  if (r.status !== 201) throw new Error(`sale: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body as { id: string; invoiceNo: string | null; total: string };
}
/** The raw bytes of a response (inject's text would mangle a PDF). */
async function raw(url: string, token?: string) {
  const r = await h.app.inject({ method: "GET", url: `/api/v1${url}`, headers: token ? { authorization: `Bearer ${token}`, origin: "http://localhost:4173" } : {} });
  return { status: r.statusCode, headers: r.headers, bytes: r.rawPayload };
}
const send = (s: Salon, id: string, body: Record<string, unknown>, token = s.token) => call(h, "POST", `/sales/${id}/send`, { token, body });
const sms = async (to: string) =>
  (await call(h, "GET", `/dev/sms?to=${encodeURIComponent(to)}`, { origin: null })).body.data as { text: string; kind: string; tenantId: string }[];
const mailTo = async (to: string) => (await call(h, "GET", `/dev/mail?to=${encodeURIComponent(to)}&kind=receipt`)).body.data as { subject: string; link: string; text: string; attachments: { filename: string; size: number }[] }[];
const pathOf = (link: string) => new URL(link).pathname.replace(/^\/api\/v1/, "") + new URL(link).search;

describe("receipt PDF", () => {
  it("an 80 mm PDF named after the invoice; Hindi and accented names print; several at once", async () => {
    const s = await ontario();
    const c = await client(s, { firstName: "आशा", lastName: "Côté" });
    const sale = await sell(s, { clientId: c.id });
    const r = await raw(`/sales/${sale.id}/receipt.pdf`, s.token);
    expect(r.status).toBe(200);
    expect(r.headers["content-type"]).toBe("application/pdf");
    expect(r.headers["content-disposition"]).toBe(`inline; filename="${sale.invoiceNo}.pdf"`);
    expect(r.headers["cache-control"]).toBe("private, no-store");
    const pdf = r.bytes.toString("latin1");
    expect(pdf.startsWith("%PDF-")).toBe(true);
    // 80 mm wide (226.77 pt), as long as the receipt.
    expect(pdf).toMatch(/\/MediaBox \[0 0 226\.77\d* \d+(\.\d+)?\]/);
    expect(pdf.match(/\/Type \/Page\n/g)).toHaveLength(1);
    // The document title (Info dictionary).
    expect(pdf).toContain(`(Receipt ${sale.invoiceNo})`);
    // Devanagari and Latin fonts are embedded for the client's name.
    expect(pdf).toMatch(/NotoSansDevanagari/);
    const many = await Promise.all([1, 2, 3, 4, 5].map(() => raw(`/sales/${sale.id}/receipt.pdf`, s.token)));
    expect(many.map((x) => [x.status, x.bytes.subarray(0, 5).toString()])).toEqual(Array(5).fill([200, "%PDF-"]));
  });

  it("an unpaid sale gives a bill; who may see it; another salon's sale is 404", async () => {
    const s = await ontario();
    const open = await sell(s, { payments: [] });
    expect(open.invoiceNo).toBeNull();
    const r = await raw(`/sales/${open.id}/receipt.pdf`, s.token);
    expect([r.status, r.headers["content-disposition"]]).toEqual([200, 'inline; filename="bill.pdf"']);
    expect((await raw(`/sales/${open.id}/receipt.pdf`)).status).toBe(401);
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await raw(`/sales/${open.id}/receipt.pdf`, desk.token)).status).toBe(200);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await raw(`/sales/${open.id}/receipt.pdf`, stylist.token)).status).toBe(403);
    expect((await send(s, open.id, { channel: "sms" }, stylist.token)).status).toBe(403);
    expect((await raw(`/sales/00000000-0000-4000-8000-000000000000/receipt.pdf`, s.token)).status).toBe(404);
    const other = await ontario();
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/sales/${open.id}/receipt.pdf` },
      { method: "POST", url: `/sales/${open.id}/send`, body: { channel: "email", to: "x@example.com" } },
    ]);
  });
});

describe("sending the receipt", () => {
  it("by email with the PDF attached, to the client's address or one typed in; audited without the full address", async () => {
    const s = await ontario();
    const email = `mira.${Date.now()}@example.com`;
    const c = await client(s, { email });
    const sale = await sell(s, { clientId: c.id });
    const r = await send(s, sale.id, { channel: "email" });
    expect(r.status).toBe(200);
    expect(r.body).toEqual({ channel: "email", to: email });
    const [m] = await mailTo(email);
    expect(m).toMatchObject({ subject: `Your receipt from ${s.name} (${sale.invoiceNo})` });
    expect(m!.attachments).toEqual([{ filename: `${sale.invoiceNo}.pdf`, size: expect.any(Number) }]);
    expect(m!.attachments[0]!.size).toBeGreaterThan(1000);
    expect(m!.text).toContain("Total: CA$565.00");
    const typed = `Other.${Date.now()}@Example.com`;
    expect((await send(s, sale.id, { channel: "email", to: typed })).body.to).toBe(typed.toLowerCase());
    expect(await mailTo(typed.toLowerCase())).toHaveLength(1);
    const audit = await q("SELECT diff FROM audit_logs WHERE entity_id = $1 AND action = 'sale.receipt_sent' ORDER BY created_at", [sale.id]);
    expect(audit.map((x) => x.diff)).toEqual([
      { channel: "email", to: "m***@example.com" },
      { channel: "email", to: "o***@example.com" },
    ]);
  });

  it("a client with no email, or none at all: the address is asked for; a bad one is refused", async () => {
    const s = await ontario();
    const c = await client(s);
    const sale = await sell(s, { clientId: c.id });
    const none = await send(s, sale.id, { channel: "email" });
    expect([none.status, none.body.error.fields]).toEqual([400, { to: ["The client has no email address: enter one"] }]);
    const walkIn = await sell(s);
    const noPhone = await send(s, walkIn.id, { channel: "sms" });
    expect([noPhone.status, noPhone.body.error.fields]).toEqual([400, { to: ["The client has no phone number: enter one"] }]);
    const bad = await send(s, sale.id, { channel: "email", to: "not-an-email" });
    expect([bad.status, bad.body.error.fields]).toEqual([400, { to: ["Enter a valid email address"] }]);
    const badPhone = await send(s, sale.id, { channel: "whatsapp", to: "416 555 0100" });
    expect([badPhone.status, badPhone.body.error.fields]).toEqual([400, { to: ["Use international format, e.g. +919876543210"] }]);
    const badChannel = await send(s, sale.id, { channel: "fax" });
    expect(badChannel.status).toBe(400);
  });

  it("by text message: a link that opens the PDF without signing in, only with its own key", async () => {
    const s = await ontario();
    const c = await client(s);
    const sale = await sell(s, { clientId: c.id });
    const r = await send(s, sale.id, { channel: "sms" });
    expect(r.body).toEqual({ channel: "sms", to: c.phone });
    const [msg] = await sms(c.phone);
    expect(msg).toMatchObject({ kind: "receipt", tenantId: s.tenantId });
    expect(msg!.text).toContain(`Your receipt ${sale.invoiceNo} (CA$565.00): `);
    const link = /(https?:\/\/\S+)/.exec(msg!.text)![1]!;
    const path = pathOf(link);
    expect(path).toMatch(new RegExp(`^/public/${s.slug}/receipts/${sale.id}\\.pdf\\?key=[A-Za-z0-9_-]{43}$`));
    const open = await raw(path);
    expect([open.status, open.headers["content-type"], open.bytes.subarray(0, 5).toString()]).toEqual([200, "application/pdf", "%PDF-"]);

    // Every wrong part is the same 404: the key, the salon, another sale with this sale's key, a missing key.
    const key = new URL(link).searchParams.get("key")!;
    const other = await sell(s);
    const otherSalon = await ontario();
    for (const p of [
      path.replace(/key=.*/, `key=${key.slice(0, -2)}xx`),
      path.replace(`/public/${s.slug}/`, `/public/${otherSalon.slug}/`),
      path.replace(sale.id, other.id),
      path.replace(sale.id, "not-a-sale"),
      `/public/no-such-salon-${Date.now()}/receipts/${sale.id}.pdf?key=${key}`,
    ])
      expect([p, (await raw(p)).status]).toEqual([p, 404]);
    expect((await raw(path.replace(/\?key=.*/, ""))).status).toBe(400);
  });

  it("by WhatsApp: a click-to-chat link with the message written, for the till to open", async () => {
    const s = await ontario();
    const c = await client(s);
    const sale = await sell(s, { clientId: c.id });
    const r = await send(s, sale.id, { channel: "whatsapp" });
    expect(r.status).toBe(200);
    const url = new URL(r.body.whatsapp);
    expect(`${url.origin}${url.pathname}`).toBe(`https://wa.me/${c.phone.slice(1)}`);
    const text = url.searchParams.get("text")!;
    expect(text).toContain(`${s.name}: thank you for your visit. Your receipt ${sale.invoiceNo} (CA$565.00): `);
    expect((await raw(pathOf(/(https?:\/\/\S+)/.exec(text)![1]!))).status).toBe(200);
    // Nothing went out from the server.
    expect(await sms(c.phone)).toEqual([]);
  });
});

describe("Settings → Receipts", () => {
  it("defaults; tax numbers tidied; the prefix numbers the next sale; partial changes keep the rest; audited and announced", async () => {
    const s = await ontario();
    const empty = await call(h, "GET", "/receipt-settings", { token: s.token });
    expect(empty.body).toEqual({ legalName: s.name, gstin: null, gstHstNumber: null, qstNumber: null, invoicePrefix: null, receiptHeader: null, receiptFooter: null });
    const r = await call(h, "PATCH", "/receipt-settings", {
      token: s.token,
      body: { legalName: "Glow Studio Inc.", gstHstNumber: "123456789rt0001", qstNumber: "1234567890 tq 0001", invoicePrefix: "GS/26-", receiptFooter: "Exchanges within 14 days" },
    });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ legalName: "Glow Studio Inc.", gstHstNumber: "123456789 RT0001", qstNumber: "1234567890 TQ0001", invoicePrefix: "GS/26-", receiptFooter: "Exchanges within 14 days" });
    const sale = await sell(s);
    expect(sale.invoiceNo).toBe("GS/26-000001");
    // A "/" in the invoice number becomes "-" in the file name.
    expect((await raw(`/sales/${sale.id}/receipt.pdf`, s.token)).headers["content-disposition"]).toBe('inline; filename="GS-26-000001.pdf"');
    const again = await call(h, "PATCH", "/receipt-settings", { token: s.token, body: { receiptHeader: "Open 7 days", qstNumber: "" } });
    expect(again.body).toMatchObject({ legalName: "Glow Studio Inc.", gstHstNumber: "123456789 RT0001", qstNumber: null, receiptHeader: "Open 7 days" });
    const audit = await q("SELECT action, entity FROM audit_logs WHERE tenant_id = $1 AND action = 'receipt_settings.update'", [s.tenantId]);
    expect(audit).toHaveLength(2);
    // Another salon sees its own (empty) settings.
    const other = await ontario();
    expect((await call(h, "GET", "/receipt-settings", { token: other.token })).body.gstHstNumber).toBeNull();
  });

  it("checks each field; only owners and managers change them", async () => {
    const s = await ontario();
    const bad = await call(h, "PATCH", "/receipt-settings", {
      token: s.token,
      body: { gstin: "123", gstHstNumber: "12345678 RT0001", qstNumber: "1234567890 RT0001", invoicePrefix: "TOO-LONG-PREFIX", receiptHeader: "x".repeat(301) },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({
      gstin: ["Not a valid GSTIN"],
      gstHstNumber: ["Like 123456789 RT0001"],
      qstNumber: ["Like 1234567890 TQ0001"],
      invoicePrefix: ["At most 10 characters"],
      receiptHeader: ["At most 300 characters"],
    });
    expect((await call(h, "PATCH", "/receipt-settings", { token: s.token, body: { invoicePrefix: "INV#" } })).body.error.fields).toEqual({ invoicePrefix: ["Letters, digits, - and / only"] });
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/receipt-settings", { token: desk.token })).status).toBe(200);
    expect((await call(h, "PATCH", "/receipt-settings", { token: desk.token, body: { legalName: "Mine" } })).status).toBe(403);
    expect((await call(h, "PATCH", "/receipt-settings", { body: { legalName: "Mine" } })).status).toBe(401);
  });

  it("India: the GSTIN prints, the invoice is a tax invoice", async () => {
    const s = await named(await salonIn(h));
    const r = await call(h, "PATCH", "/receipt-settings", { token: s.token, body: { gstin: "27abcde1234f1z5" } });
    expect(r.body.gstin).toBe("27ABCDE1234F1Z5");
    const sale = await sell(s, { payments: [{ method: "upi", amount: "500" }] });
    const pdf = (await raw(`/sales/${sale.id}/receipt.pdf`, s.token)).bytes.toString("latin1");
    expect(pdf).toContain(`(Tax invoice ${sale.invoiceNo})`);
  });
});
