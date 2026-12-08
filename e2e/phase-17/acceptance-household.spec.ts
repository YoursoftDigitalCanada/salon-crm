// PLAN.md §13 final acceptance, scenario 24 "the household": a family on one phone number. On the client page, "Add
// family member on this number" makes a second profile sharing the holder's number, the household is listed, and a
// member can be unlinked (each change audited). On WhatsApp, the AI bot is told who shares the number, asks whom a
// booking is for, and books for the person named. CHANNELS_MODE=fake plays Meta (signed webhooks in), AI_MODE=fake plays
// OpenAI (answers scripted per salon at /dev/ai/script). The menu's Flow and the phone receptionist on a shared number:
// apps/api/test/household.spec.ts and apps/voice/test/household.spec.ts.
import { createHmac } from "node:crypto";
import { indianMobile } from "./phones";
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { call, salon } from "../phase-7/fixtures";

const APP_SECRET = "fake-meta-app-secret-for-tests";

test.use({ locale: "en-CA" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** Meta's signed messages webhook for a salon's number. */
function whatsapp(page: Page, su: { wabaId: string; phoneNumberId: string }) {
  return async (value: Record<string, unknown>) => {
    const payload = JSON.stringify({ object: "whatsapp_business_account", entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, ...value } }] }] });
    const r = await page.request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
}

test.describe("§13.24 the household: several clients on one phone number", () => {
  test("§13.24 the client page adds a family member on the number, lists the household and unlinks; each change is audited", async ({ page }) => {
    const s = await salon(page, "Household Salon");
    const mobile = `+91${indianMobile()}`;
    const priya = await call(page, s.token, "/clients", { firstName: "Priya", lastName: "Shah", phone: mobile });
    await page.goto(`${WEB}/contacts/${priya.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Household" }).click();
    const household = page.getByTestId("household");
    await expect(household).toContainText("Nobody else on this number");

    const form = household.getByRole("form", { name: "Add family member on this number" });
    await form.getByLabel("First name").fill("Anya");
    await form.getByLabel("Last name").fill("Shah");
    await form.getByRole("button", { name: "Add family member" }).click();
    const members = household.getByTestId("household-member");
    await expect(members).toHaveCount(2);
    await expect(members.nth(0)).toContainText("Priya Shah");
    await expect(members.nth(0)).toContainText(`Holds ${mobile}`);
    await expect(members.nth(1)).toContainText("Anya Shah");
    await expect(members.nth(1)).toContainText("Shares this number");

    // A second profile, without a number of its own, in Priya's household.
    const rows = await sql<{ first_name: string; phone_e164: string | null; household_id: string | null }>(
      "SELECT c.first_name, c.phone_e164, c.household_id FROM clients c JOIN clients h ON h.household_id = c.household_id WHERE h.id = $1 ORDER BY c.created_at",
      [priya.id],
    );
    expect(rows.map((r) => [r.first_name, r.phone_e164])).toEqual([
      ["Priya", mobile],
      ["Anya", null],
    ]);

    // Anya's own page shows the same household; the holder can't be unlinked (no Unlink on her row).
    await members.nth(1).getByRole("button", { name: "Anya Shah" }).click();
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Household" }).click();
    await expect(page.getByTestId("household-member")).toHaveCount(2);
    await expect(page.getByTestId("household-member").nth(0).getByRole("button", { name: "Unlink" })).toHaveCount(0);

    await page.getByTestId("household-member").nth(1).getByRole("button", { name: "Unlink" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText("Unlink Anya Shah?");
    await dialog.getByRole("button", { name: "Unlink" }).click();
    await expect(page.getByTestId("household")).toContainText("Nobody else on this number");
    await expect(page.getByTestId("household-member")).toHaveCount(0);

    const audit = await sql<{ action: string }>("SELECT a.action FROM audit_logs a JOIN clients c ON c.id::text = a.entity_id::text WHERE c.first_name = 'Anya' AND a.tenant_id = (SELECT tenant_id FROM clients WHERE id = $1) AND a.action LIKE 'client.household.%' ORDER BY a.created_at", [priya.id]);
    expect(audit.map((a) => a.action)).toEqual(["client.household.add", "client.household.unlink"]);
  });

  test("§13.24 on WhatsApp the AI bot asks which person on the shared number the booking is for, and books for the one named", async ({ page, request }) => {
    const s = await salon(page, "Household Bot Salon");
    await page.goto(`${WEB}/settings/channels`);
    await page.getByRole("button", { name: "Connect WhatsApp" }).click();
    await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
    await page.getByTestId("whatsapp-ai").getByRole("switch", { name: "AI replies" }).click();
    await expect(page.getByTestId("whatsapp-ai").getByRole("switch", { name: "AI replies" })).toHaveAttribute("aria-checked", "true");
    const [t] = await sql<{ id: string }>("SELECT id FROM tenants WHERE slug = $1", [s.slug]);
    const tenantId = t!.id;
    const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
    const hook = whatsapp(page, acct.account);

    // Priya holds the number; Anya was added on it from Priya's page.
    const mobile = `+91${indianMobile()}`;
    const priya = await call(page, s.token, "/clients", { firstName: "Priya", lastName: "Shah", phone: mobile });
    const anya = (await call<{ added: string }>(page, s.token, `/clients/${priya.id}/household`, { firstName: "Anya", lastName: "Shah" })).added;

    const say = (body: string) => hook({ contacts: [{ profile: { name: "Priya" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.hh.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "text", text: { body } }] });
    const script = async (answers: unknown[]) => expect((await request.post(`${API}/dev/ai/script`, { data: { tenantId, answers, replace: true } })).status()).toBe(200);
    const seen = async () => JSON.stringify((await (await request.get(`${API}/dev/ai/calls?tenantId=${tenantId}`)).json()).data);

    // Tomorrow in the salon's zone (India); the salon is closed on Sundays, so then the day after.
    const ist = (d: number) => new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Kolkata", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(Date.now() + d * 86_400_000));
    const day = new Date(`${ist(1)}T12:00:00Z`).getUTCDay() === 0 ? ist(2) : ist(1);
    const eleven = new Date(`${day}T11:00:00+05:30`).toISOString();

    // The bot tries to book without saying for whom: the tool tells it to ask, with the names on the number.
    await script([{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.cut], staff_id: s.asha, starts_at: eleven } }] }, { text: "Who is the booking for: Priya or Anya?" }]);
    await say("Book a haircut tomorrow at 11 with Asha");
    await page.goto(`${WEB}/inbox`);
    await page.getByRole("button", { name: /Priya/ }).first().click();
    const thread = page.getByTestId("ib-msg");
    await expect(thread.filter({ hasText: "Who is the booking for: Priya or Anya?" })).toContainText("Assistant (AI)");
    const asked = await seen();
    expect(asked).toContain("Several clients of the salon share this phone number: Priya, Anya.");
    expect(asked).toContain("Several people share this number (Priya, Anya)");
    expect(await sql("SELECT 1 FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.id = ANY($1)", [[priya.id, anya]])).toEqual([]);

    // "For Anya": booked for Anya's own profile, not Priya's.
    await script([{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.cut], staff_id: s.asha, starts_at: eleven, person: "Anya" } }] }, { text: "Booked! Anya's haircut with Asha at 11:00." }]);
    await say("It's for Anya");
    await expect(thread.filter({ hasText: "Booked! Anya's haircut with Asha at 11:00." })).toBeVisible();
    const booked = await sql<{ client_id: string; source: string; starts_at: Date }>("SELECT client_id, source, starts_at FROM appointments WHERE client_id = ANY($1)", [[priya.id, anya]]);
    expect(booked.map((b) => [b.client_id, b.source, new Date(b.starts_at).toISOString()])).toEqual([[anya, "whatsapp", eleven]]);
  });
});
