// Phase 11 feedback → reviews on WhatsApp (PLAN.md §2I; review log #64): the owner sends the review request's WhatsApp
// template to Meta, with its five rating buttons. After a visit is completed, the client who opted in to WhatsApp gets
// it and taps "⭐ Bad": the salon's number says sorry, the owner's bell rings, the tap is in the Inbox with the bot
// paused, and the review shows under Reviews as one from WhatsApp, with a task to call them back. A happy client taps
// 5 stars and is offered the salon's Google page. CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { at, call, phone, rules, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("a 1-star tap on WhatsApp rings the owner's bell and pauses the bot; a 5-star tap gets the Google link", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Review Salon");
  await rules(page, s, { googleReviewUrl: "https://g.page/r/wa-review/review", reviewRequestDelayH: 0 });
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;

  // The review request's template carries the rating buttons; sent to Meta, approved.
  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  const row = page.getByTestId("wa-template-review_request");
  await row.getByRole("button", { name: "Edit Review request" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByRole("group", { name: "Reply buttons" })).toContainText("⭐⭐⭐⭐⭐ Loved it⭐⭐⭐⭐ Good⭐⭐⭐ OK⭐⭐ Not great⭐ Bad");
  await dialog.getByRole("button", { name: "Send to Meta" }).click();
  await expect(row).toContainText("In review");
  expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId, name: "review_request_v1", language: "en", event: "APPROVED" } })).status()).toBe(200);
  await expect(row).toContainText("Approved");

  /** A completed visit for a new client who opted in to WhatsApp; returns the visit and their number. */
  const visit = async (firstName: string, hhmm: string) => {
    const client = await call(page, s.token, "/clients", { firstName, phone: `+91${phone()}`, optInWhatsapp: true });
    const appt = await call(page, s.token, "/appointments", { serviceIds: [s.cut], staffId: s.asha, startsAt: at(hhmm), clientId: client.id });
    await call(page, s.token, `/appointments/${appt.id}/complete`, {});
    const mobile = (await sql<{ phone_e164: string }>("SELECT phone_e164 FROM clients WHERE id = $1", [client.id]))[0]!.phone_e164;
    return { id: appt.id, mobile };
  };
  const messages = async (mobile: string) =>
    ((await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: { body: { type?: string; to?: string; text?: { body: string }; template?: { name: string } } }[] }).data
      .map((c) => c.body)
      .filter((b) => b.to === mobile.slice(1));
  const tap = async (mobile: string, text: string, payload: string) => {
    const body = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Nisha" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.rate.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), type: "button", button: { text, payload } }] } }] }],
    });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(body).digest("hex")}` }, data: body });
    expect(r.status()).toBe(200);
  };

  // The request goes out on WhatsApp right after the visit (the salon's delay is 0).
  const sad = await visit("Nisha", "10:00");
  await expect.poll(async () => (await messages(sad.mobile)).find((b) => b.type === "template")?.template?.name).toBe("review_request_v1");

  await page.goto(`${WEB}/inbox`);
  const bell = page.getByRole("button", { name: /^Notifications/ });
  await tap(sad.mobile, "⭐ Bad", `rate:1:${sad.id}`);
  await expect.poll(async () => (await messages(sad.mobile)).find((b) => b.type === "text")?.text?.body).toMatch(/^We're sorry, Nisha\. Someone from WhatsApp Review Salon will be in touch/);
  await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
  await bell.click();
  await page.getByRole("button", { name: /Nisha rated their visit 1★/ }).click();
  await expect(page).toHaveURL(`${WEB}/reviews`);
  const review = page.getByTestId("review").filter({ hasText: "Nisha" });
  await expect(review).toContainText("by WhatsApp");

  // The tap is in the Inbox, and the bot leaves the chat to the team.
  await page.goto(`${WEB}/inbox`);
  await page.getByRole("button", { name: /Nisha/ }).first().click();
  await expect(page.getByTestId("ib-msg").filter({ hasText: "⭐ Bad" })).toBeVisible();
  await expect(page.getByTestId("ib-bot")).toContainText("Bot paused until");

  // The task to call them back.
  const [task] = await sql<{ title: string }>("SELECT title FROM tasks WHERE appointment_id = $1", [sad.id]);
  expect(task!.title).toBe("Nisha rated their visit 1★: call them back");

  // A happy client is offered the salon's Google page.
  const happy = await visit("Kabir", "11:00");
  await expect.poll(async () => (await messages(happy.mobile)).some((b) => b.type === "template")).toBe(true);
  await tap(happy.mobile, "⭐⭐⭐⭐⭐ Loved it", `rate:5:${happy.id}`);
  await expect.poll(async () => (await messages(happy.mobile)).find((b) => b.type === "text")?.text?.body).toMatch(/Would you share it on Google too\? .+: https:\/\/g\.page\/r\/wa-review\/review$/);
});
