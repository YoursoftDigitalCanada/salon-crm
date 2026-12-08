// PLAN.md §13 final acceptance, scenarios 9, 16 and 17: workflows firing with CASL consent (Canadian salon), the AI bot
// on WhatsApp in Hinglish with real free slots and the hand-off to a person (Indian salon), and the WhatsApp e-bill on a
// paid sale with its email fallback (Canadian salon, CA$). CHANNELS_MODE=fake plays Meta (signed webhooks in, sends kept
// by the stand-in), AI_MODE=fake plays OpenAI (answers scripted per salon at /dev/ai/script), mail is captured.
import { createHmac } from "node:crypto";
import { indianMobile, torontoMobile } from "./phones";
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, registerOwner, uniqueEmail, WEB } from "../support/session";
import { call, salon } from "../phase-7/fixtures";

const APP_SECRET = "fake-meta-app-secret-for-tests";

test.use({ locale: "en-CA" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** A Canadian salon (Toronto, CAD) with a Cut at CA$50 and Asha. */
async function torontoSalon(page: Page, name: string) {
  const { token, tenantId } = await registerOwner(page, { businessName: name, timezone: "America/Toronto" });
  const cut = (await call(page, token, "/services", { name: "Cut", durationMin: 30, price: "50" })).id;
  const asha = (await call(page, token, "/staff", { name: "Asha" })).id;
  await call(page, token, `/staff/${asha}/services`, { services: [{ serviceId: cut }] }, "put");
  return { token, tenantId, cut, asha };
}


/** Meta's signed messages webhook for a salon's number. */
function whatsapp(page: Page, su: { wabaId: string; phoneNumberId: string }) {
  return async (value: Record<string, unknown>) => {
    const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, ...value } }] }] });
    const r = await page.request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
}

test.describe("§13.9 workflows and campaigns respect consent; WhatsApp replies reach the Inbox", () => {
  test("§13.9 the birthday and 60-day reactivation workflows fire once each, only for clients with express or implied consent (CASL)", async ({ page, request }) => {
    const s = await torontoSalon(page, "Workflow Salon Toronto");
    await page.goto(`${WEB}/workflows`);
    for (const name of ["Birthday", "We miss you"]) {
      await page.getByRole("switch", { name: `Turn on ${name}` }).click();
      await expect(page.getByRole("switch", { name: `Turn off ${name}` })).toHaveAttribute("aria-checked", "true");
    }
    // "Today" in Toronto, at 11:00 (the daily scan starts from 09:00 in the salon's zone).
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Toronto", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
    const at11 = new Date(`${today}T11:00:00-05:00`);
    const md = today.slice(5);
    const yes = await call(page, s.token, "/clients", { firstName: "Bea", lastName: "Yes", email: uniqueEmail("bea"), birthday: `1990-${md}`, optInMarketing: true });
    const no = await call(page, s.token, "/clients", { firstName: "Noah", lastName: "No", email: uniqueEmail("noah"), birthday: `1991-${md}`, optInMarketing: false });
    const lapsed = await call(page, s.token, "/clients", { firstName: "Lia", lastName: "Lapsed", email: uniqueEmail("lia"), optInMarketing: true });
    // No tick box, but a visit 60 days ago: CASL's implied consent (a purchase in the last two years) lets it go.
    const implied = await call(page, s.token, "/clients", { firstName: "Leo", lastName: "Implied", email: uniqueEmail("leo"), optInMarketing: false });
    // Lapsed too, but unsubscribed: nothing.
    const unsub = await call(page, s.token, "/clients", { firstName: "Uma", lastName: "Unsubscribed", email: uniqueEmail("uma"), optInMarketing: false });
    const sixtyAgo = new Date(at11.getTime() - 60 * 86_400_000);
    await sql("UPDATE clients SET last_visit_at = $2 WHERE id = ANY($1::uuid[])", [[lapsed.id, implied.id, unsub.id], sixtyAgo]);
    await sql("UPDATE clients SET marketing_unsubscribed_at = now() WHERE id = $1", [unsub.id]);

    // The daily scan, twice: each fires once.
    for (let i = 0; i < 2; i++) expect((await request.post(`${API}/dev/workflows/daily`, { data: { at: at11.toISOString() } })).status()).toBe(200);
    const sent = async (clientId: string, event: string) => (await sql<{ status: string }>("SELECT status FROM notification_log WHERE client_id = $1 AND event = $2", [clientId, event])).length;
    await expect.poll(() => sent(yes.id, "birthday")).toBe(1);
    await expect.poll(() => sent(lapsed.id, "reactivation")).toBe(1);
    await expect.poll(() => sent(implied.id, "reactivation")).toBe(1);
    expect(await sent(no.id, "birthday")).toBe(0);
    expect(await sent(unsub.id, "reactivation")).toBe(0);
    // Campaign to a segment skipping opted-out clients: e2e/phase-10/campaigns.spec.ts and phase-11/whatsapp-broadcasts.spec.ts;
    // a WhatsApp reply landing in the Inbox and the staff reply: e2e/phase-11/whatsapp-inbox.spec.ts.
  });
});

test.describe("§13.16 WhatsApp booking with the AI bot", () => {
  test("§13.16 'kal 5 baje Rahul ke saath haircut': the bot offers Rahul's real free times and books; 'talk to human' pauses it", async ({ page, request }) => {
    const s = await salon(page, "Hinglish Bot Salon");
    const rahul = (await call(page, s.token, "/staff", { name: "Rahul" })).id;
    await call(page, s.token, `/staff/${rahul}/services`, { services: [{ serviceId: s.cut }] }, "put");
    await page.goto(`${WEB}/settings/channels`);
    await page.getByRole("button", { name: "Connect WhatsApp" }).click();
    await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
    await page.getByTestId("whatsapp-ai").getByRole("switch", { name: "AI replies" }).click();
    await expect(page.getByTestId("whatsapp-ai").getByRole("switch", { name: "AI replies" })).toHaveAttribute("aria-checked", "true");
    const [t] = await sql<{ id: string }>("SELECT id FROM tenants WHERE slug = $1", [s.slug]);
    const tenantId = t!.id;
    const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
    const hook = whatsapp(page, acct.account);
    const mobile = `+91${indianMobile()}`;
    const say = (body: string) => hook({ contacts: [{ profile: { name: "Ravi" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.p17.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] });
    const script = async (answers: unknown[]) => expect((await request.post(`${API}/dev/ai/script`, { data: { tenantId, answers, replace: true } })).status()).toBe(200);

    // "kal" is tomorrow in the salon's zone (India); the salon is closed on Sundays, so then "parso".
    const ist = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + d * 86_400_000));
    const sunday = new Date(`${ist(1)}T12:00:00Z`).getUTCDay() === 0;
    const day = sunday ? ist(2) : ist(1);
    const word = sunday ? "parso" : "kal";
    const five = new Date(`${day}T17:00:00+05:30`).toISOString();

    await script([
      { calls: [{ name: "list_services", arguments: {} }] },
      { calls: [{ name: "check_availability", arguments: { service_ids: [s.cut], staff_id: rahul, date: day } }] },
      { text: "Rahul 5 baje free hai (17:00). Book kar doon?" },
    ]);
    await say(`${word} 5 baje Rahul ke saath haircut`);
    await page.goto(`${WEB}/inbox`);
    await page.getByRole("button", { name: /Ravi/ }).first().click();
    const thread = page.getByTestId("ib-msg");
    await expect(thread.filter({ hasText: "Rahul 5 baje free hai" })).toContainText("Assistant (AI)");
    // The times the bot was given are Rahul's real free slots for that day, 17:00 among them.
    const real = (await (await request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${rahul}&date=${day}`, { headers: { origin: "http://localhost:4174" } })).json()) as { slots: { startsAt: string; time: string }[] };
    expect(real.slots.map((x) => x.time)).toContain("17:00");
    const seen = JSON.stringify((await (await request.get(`${API}/dev/ai/calls?tenantId=${tenantId}`)).json()).data);
    expect(seen).toContain(five);

    await script([{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.cut], staff_id: rahul, starts_at: five, name: "Ravi Kumar" } }] }, { text: "Booked! Haircut with Rahul at 17:00." }]);
    await say("haan, book karo");
    await expect(thread.filter({ hasText: "Booked! Haircut with Rahul at 17:00." })).toBeVisible();
    const [appt] = await sql<{ source: string; starts_at: Date; staff_id: string }>(
      "SELECT a.source, a.starts_at, ai.staff_id FROM appointments a JOIN clients c ON c.id = a.client_id JOIN appointment_items ai ON ai.appointment_id = a.id WHERE c.phone_e164 = $1",
      [mobile],
    );
    expect(appt!.source).toBe("whatsapp");
    expect(appt!.staff_id).toBe(rahul);
    expect(new Date(appt!.starts_at).toISOString()).toBe(five);
    // The slot is gone from the public page too.
    const after = (await (await request.get(`${API}/public/${s.slug}/availability?serviceIds=${s.cut}&staffId=${rahul}&date=${day}`, { headers: { origin: "http://localhost:4174" } })).json()) as { slots: { time: string }[] };
    expect(after.slots.map((x) => x.time)).not.toContain("17:00");

    // "talk to human": the chat is the team's, and the bot stops answering.
    await script([{ calls: [{ name: "talk_to_human", arguments: { reason: "asked for a person" } }] }, { text: "Someone from the salon will reply here soon." }]);
    await say("talk to human");
    await expect(thread.filter({ hasText: "Someone from the salon will reply here soon." })).toBeVisible();
    await expect(page.getByTestId("ib-bot")).toContainText("Bot paused until");
    const before = ((await (await request.get(`${API}/dev/ai/calls?tenantId=${tenantId}`)).json()).data as unknown[]).length;
    await script([{ text: "THE BOT SHOULD NOT SAY THIS" }]);
    await say("hello? koi hai?");
    await expect(thread.filter({ hasText: "hello? koi hai?" })).toBeVisible();
    await page.waitForTimeout(1500);
    await expect(thread.filter({ hasText: "THE BOT SHOULD NOT SAY THIS" })).toHaveCount(0);
    expect(((await (await request.get(`${API}/dev/ai/calls?tenantId=${tenantId}`)).json()).data as unknown[]).length).toBe(before);
    // The hand-off gave the chat to someone: the owner (no default Inbox assignee is set), who sees it as theirs and was told on the bell.
    await expect(page.locator(".ib-states")).toContainText("Assigned to you");
    const auth = { authorization: `Bearer ${s.token}` };
    const owner = ((await (await request.get(`${API}/me`, { headers: auth })).json()) as { user: { id: string; name: string } }).user;
    const chats = ((await (await request.get(`${API}/inbox?channel=whatsapp&status=all`, { headers: auth })).json()) as { data: { address: string; assignee: { id: string; name: string } | null }[] }).data;
    expect(chats.find((c) => c.address === mobile)?.assignee).toEqual({ id: owner.id, name: owner.name });
    await page.getByRole("button", { name: /^Notifications/ }).click();
    await expect(page.getByRole("button", { name: /Ravi.* asked for a person/ })).toBeVisible();
    await page.keyboard.press("Escape");
    // The first-time "Hi" → WhatsApp Flow booking: e2e/phase-11/whatsapp-booking-flow.spec.ts.
  });
});

test.describe("§13.17 the WhatsApp e-bill and its email fallback", () => {
  test("§13.17 a paid sale sends the PDF bill on WhatsApp within 30 s (CA$); when Meta can't deliver it, it goes by email", async ({ page, request }) => {
    const s = await torontoSalon(page, "E-bill Salon Toronto");
    const su = (await (await request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
    await call(page, s.token, "/whatsapp/embedded-signup", su);
    await call(page, s.token, "/whatsapp/templates/payment_receipt/submit?locale=en", {});
    const [tpl] = await sql<{ name: string }>("SELECT name FROM wa_templates WHERE event_key = 'payment_receipt' AND wa_account_id IN (SELECT id FROM wa_accounts WHERE waba_id = $1)", [su.wabaId]);
    expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId: su.wabaId, name: tpl!.name, language: "en", event: "APPROVED" } })).status()).toBe(200);
    const mobile = torontoMobile();
    const email = uniqueEmail("bill");
    const client = await call(page, s.token, "/clients", { firstName: "Maya", lastName: "Tremblay", phone: mobile, email, optInWhatsapp: true });

    // A paid sale at the till (the API the till calls): its total read from the sale left open, so taxes don't matter.
    const items = [{ type: "service", refId: s.cut, staffId: s.asha }];
    const open = await call<{ id: string; total: string }>(page, s.token, "/sales", { clientId: client.id, items });
    const started = Date.now();
    await call(page, s.token, `/sales/${open.id}/payments`, { payments: [{ method: "card", amount: open.total }] });
    type Sent = { body: { to?: string; template?: { name: string; components: { type: string; parameters: { text?: string; document?: { link: string; filename: string } }[] }[] } } };
    let bill: Sent | undefined;
    await expect
      .poll(
        async () => {
          const all = (await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${su.phoneNumberId}`)).json()) as { data: Sent[] };
          bill = all.data.find((c) => c.body.to === mobile.slice(1) && c.body.template?.name === tpl!.name);
          return Boolean(bill);
        },
        { timeout: 30_000 },
      )
      .toBe(true);
    expect(Date.now() - started).toBeLessThan(30_000);
    const comps = bill!.body.template!.components;
    const doc = comps.find((c) => c.type === "header")!.parameters[0]!.document!;
    const pdf = await request.get(doc.link);
    expect(pdf.headers()["content-type"]).toContain("application/pdf");
    const words = comps.find((c) => c.type === "body")!.parameters.map((p) => p.text ?? "").join(" ");
    expect(words).toContain("CA$");
    expect(words).not.toContain("₹");

    // Meta reports it undelivered: the same bill by email, once.
    const [log] = await sql<{ provider_id: string }>("SELECT provider_id FROM notification_log WHERE dedupe_key = $1", [`payment_receipt:${open.id}:whatsapp`]);
    for (let i = 0; i < 2; i++)
      await whatsapp(page, su)({ statuses: [{ id: log!.provider_id, status: "failed", timestamp: String(Math.floor(Date.now() / 1000)), recipient_id: mobile.slice(1), errors: [{ code: 131026, title: "Message undeliverable" }] }] });
    await expect.poll(async () => (await (await request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}`)).json()).data.length, { timeout: 15_000 }).toBe(1);
    const mail = (await (await request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}`)).json()).data[0] as { subject: string };
    expect(mail.subject).toContain("Your receipt from E-bill Salon Toronto");
    // The salon sees both in its message log.
    await page.goto(`${WEB}/workflows/log`);
    const rows = page.getByTestId("log-row").filter({ hasText: "Maya Tremblay" });
    await expect(rows.filter({ hasText: "WhatsApp" })).toContainText("Failed");
    await expect(rows.filter({ hasText: email })).toContainText("Sent");
  });
});
