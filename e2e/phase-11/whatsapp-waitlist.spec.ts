// Phase 11 waitlist offers on WhatsApp (PLAN.md §2I "waitlist slot offers (first to tap gets it)"; review log #68): the
// owner sends the waitlist offer's WhatsApp template to Meta, with its "Book it" / "No thanks" buttons. Anna, who opted
// in to WhatsApp, waits for a morning Cut; a cancellation frees 10:30 and it's held for her: WhatsApp brings it, she taps
// "Book it", the salon's number confirms, and the time is in the calendar under her name. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { at, call, DAY, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB", timezoneId: "Asia/Kolkata" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("a freed time reaches the waiting client on WhatsApp; Book it books it", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Waitlist Salon");
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;

  // The offer's template carries its two answers; sent to Meta, approved.
  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  const row = page.getByTestId("wa-template-waitlist_offer");
  await row.getByRole("button", { name: "Edit Waitlist offer" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("group", { name: "Reply buttons" })).toContainText("Book itNo thanks");
  await dialog.getByRole("button", { name: "Send to Meta" }).click();
  await expect(row).toContainText("In review");
  expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId, name: "waitlist_offer_v1", language: "en", event: "APPROVED" } })).status()).toBe(200);
  await expect(row).toContainText("Approved");

  // Both stylists' mornings full; Anna waits for a morning Cut.
  const asha: Record<string, string> = {};
  for (const t of ["10:00", "10:30", "11:00", "11:30"]) {
    asha[t] = (await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.asha, startsAt: at(t) })).id;
    await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.bela, startsAt: at(t) });
  }
  const anna = await call(page, s.token, "/clients", { firstName: "Anna", lastName: "Rao", phone: `+91${phone()}`, optInWhatsapp: true });
  const entry = await call(page, s.token, "/waitlist", { clientId: anna.id, serviceId: s.cut, dateFrom: DAY, dateTo: DAY, timePref: "morning" });
  const mobile = (await sql<{ phone_e164: string }>("SELECT phone_e164 FROM clients WHERE id = $1", [anna.id]))[0]!.phone_e164;
  const messages = async () =>
    ((await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: { body: { type?: string; to?: string; text?: { body: string }; template?: { name: string } } }[] }).data
      .map((c) => c.body)
      .filter((b) => b.to === mobile.slice(1));

  // A cancellation frees Asha's 10:30: held for Anna, and WhatsApp tells her.
  await call(page, s.token, `/appointments/${asha["10:30"]}/cancel`, {});
  await expect.poll(async () => (await messages()).find((b) => b.type === "template")?.template?.name).toBe("waitlist_offer_v1");
  const [offer] = await sql<{ body: string; payload: { buttons: string[] } }>("SELECT body, payload FROM notification_log WHERE client_id = $1 AND event = 'waitlist_offer'", [anna.id]);
  expect(offer!.body).toMatch(/^Hi Anna, a time has opened up for your Cut at WhatsApp Waitlist Salon: .+ at 10:30.* with Asha\. We're holding it for you until .+\. Would you like it\?$/);
  const [yes] = offer!.payload.buttons;
  expect(yes).toMatch(new RegExp(`^wl:yes:${entry.id}:`));

  // She taps "Book it".
  const body = JSON.stringify({
    object: "whatsapp_business_account",
    entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Anna" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.wl.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text: "Book it", payload: yes } }] } }] }],
  });
  const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}` }, data: body });
  expect(r.status()).toBe(200);
  await expect.poll(async () => (await messages()).find((b) => b.type === "text")?.text?.body).toMatch(/^You're booked, Anna! See you on .+ at 10:30.* with Asha\.$/);

  // The calendar has her at 10:30; nobody is waiting for an answer.
  await page.goto(`${WEB}/calendar/${DAY}`);
  await expect(page.getByRole("button", { name: /^Anna Rao.*10:30–11:00/ })).toBeVisible();
  await page.getByRole("button", { name: /^Waitlist/ }).click();
  const panel = page.getByRole("dialog", { name: "Waitlist" });
  await expect(panel.getByText("Nobody is waiting.")).toBeVisible();
  await expect(panel.getByRole("list", { name: "Offers" })).toHaveCount(0);
});
