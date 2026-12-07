// Phase 11 reminder buttons (PLAN.md review log #56): a client who opted in to WhatsApp taps "Reschedule" on the
// reminder; the salon's number answers with a signed link, which opens the booking page's manage view where they pick a
// new time; then they tap "Cancel" and the booking is cancelled. CHANNELS_MODE=fake plays Meta: the tap arrives as
// Meta's signed webhook, and the stand-in keeps what the salon's number sent.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API } from "../support/session";
import { at, BOOK, call, phone, salon, WEDNESDAY } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("Reschedule on WhatsApp opens the booking page with a new time; Cancel cancels", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Buttons Salon");
  const su = (await (await request.post(`${API}/dev/whatsapp/signup`, { data: {} })).json()) as { code: string; wabaId: string; phoneNumberId: string };
  await call(page, s.token, "/whatsapp/embedded-signup", su);
  const client = await call(page, s.token, "/clients", { firstName: "Maya", phone: `+91${phone()}`, optInWhatsapp: true });
  const appt = await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.asha, startsAt: at("10:00"), clientId: client.id });
  const mobile = (await sql<{ phone_e164: string }>("SELECT phone_e164 FROM clients WHERE id = $1", [client.id]))[0]!.phone_e164;

  const tap = async (action: string) => {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: su.wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: su.phoneNumberId }, contacts: [{ profile: { name: "Maya" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.${action}.${Date.now()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text: action, payload: `appt:${action}:${appt.id}` } }] } }] }],
    });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
  /** The salon's latest free-text answer to the client. */
  const answer = async () => {
    for (let i = 0; i < 50; i++) {
      const calls = (await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${su.phoneNumberId}`)).json()) as { data: { body: { type?: string; to?: string; text?: { body: string } } }[] };
      const t = calls.data.find((c) => c.body.type === "text" && c.body.to === mobile.slice(1));
      if (t) return t.body.text!.body;
      await page.waitForTimeout(100);
    }
    throw new Error("no answer on WhatsApp");
  };

  await tap("reschedule");
  const link = /^Pick a new time here: (\S+)$/.exec(await answer())![1]!;
  const u = new URL(link);
  await page.goto(`${BOOK}${u.pathname}${u.search}`);
  await expect(page.getByTestId("manage-status")).toHaveText("Confirmed");
  await expect(page.getByTestId("manage-when")).toContainText("10:00");
  await page.getByTestId("move").click();
  await page.locator(`[data-day="${WEDNESDAY}"]`).click();
  await page.getByTestId("slot").filter({ hasText: "15:30" }).click();
  await expect(page.getByTestId("manage-done")).toHaveText("Your booking has a new time.");
  await expect(page.getByTestId("manage-when")).toContainText("15:30");

  await tap("cancel");
  await expect.poll(async () => (await sql<{ status: string }>("SELECT status FROM appointments WHERE id = $1", [appt.id]))[0]!.status).toBe("cancelled");
  await page.reload();
  await expect(page.getByTestId("manage-status")).toHaveText("Cancelled");
});
