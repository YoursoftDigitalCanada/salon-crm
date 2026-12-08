// Phase 11 AI replies on WhatsApp (PLAN.md §2I "Book via WhatsApp, AI conversational", "Human handoff"; review log
// #62): the owner connects WhatsApp and turns AI replies on in Settings → Channels. A client asks in Hinglish for a cut
// with Asha; the assistant looks up the service and Asha's free times, the client picks one, and it books. The Inbox
// shows the whole chat with the assistant's turns marked. Then the client complains: the assistant hands the chat to
// the team, the Inbox shows the bot paused (a voice note in between is heard and answered too), and the receptionist hands it back. AI_MODE=fake plays OpenAI (answers
// scripted per salon at /dev/ai/script), CHANNELS_MODE=fake plays Meta.
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { at, DAY, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("turn on AI replies; a client books a cut by chatting, then is handed to the team", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp AI Salon");
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const row = page.getByTestId("whatsapp-ai");
  await expect(row).toContainText("Off");
  await row.getByRole("switch", { name: "AI replies" }).click();
  await expect(row).toContainText("On");
  await expect(row.getByRole("switch", { name: "AI replies" })).toHaveAttribute("aria-checked", "true");

  const [t] = await sql<{ id: string }>("SELECT id FROM tenants WHERE slug = $1", [s.slug]);
  const tenantId = t!.id;
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;
  const mobile = `+91${phone()}`;
  const sayRaw = async (message: Record<string, unknown>) => {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Ravi" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.ai.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }],
    });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
  const say = (body: string) => sayRaw({ type: "text", text: { body } });
  const script = async (answers: unknown[]) => expect((await request.post(`${API}/dev/ai/script`, { data: { tenantId, answers } })).status()).toBe(200);

  // The client asks; the "model" looks up the cut and Asha's times on the day, then offers them.
  await script([
    { calls: [{ name: "list_services", arguments: {} }] },
    { calls: [{ name: "check_availability", arguments: { service_ids: [s.cut], staff_id: s.asha, date: DAY } }] },
    { text: "Asha is free at 10:00, 10:30 and 11:00. Which one?" },
  ]);
  await say("Asha ke saath haircut milega?");
  await page.goto(`${WEB}/inbox`);
  await page.getByRole("button", { name: /Ravi/ }).first().click();
  const thread = page.getByTestId("ib-msg");
  await expect(thread.filter({ hasText: "Asha is free at 10:00, 10:30 and 11:00. Which one?" })).toContainText("Assistant (AI)");

  // 11:00 it is: booked, with the client's name.
  await script([{ calls: [{ name: "book_appointment", arguments: { service_ids: [s.cut], staff_id: s.asha, starts_at: at("11:00"), name: "Ravi Kumar" } }] }, { text: "Booked! Cut with Asha at 11:00." }]);
  await say("11 baje, naam Ravi Kumar");
  await expect(thread.filter({ hasText: "Booked! Cut with Asha at 11:00." })).toBeVisible();
  const [appt] = await sql<{ source: string; first_name: string }>("SELECT a.source, c.first_name FROM appointments a JOIN clients c ON c.id = a.client_id WHERE c.phone_e164 = $1", [mobile]);
  expect(appt).toEqual({ source: "whatsapp", first_name: "Ravi" });
  await expect(page.getByTestId("ib-bot")).toContainText("The bot answers here");

  // A voice note (review log #63): the assistant hears it, and the team sees what was said.
  const id = ((await (await request.post(`${API}/dev/whatsapp/media`, { data: { phoneNumberId, mimeType: "audio/ogg; codecs=opus", base64: Buffer.from("OggS voice").toString("base64") } })).json()) as { id: string }).id;
  await request.post(`${API}/dev/ai/script`, { data: { tenantId, answers: [{ text: "Yes, there's parking behind the salon." }], transcripts: ["parking hai kya salon ke paas?"] } });
  await sayRaw({ type: "audio", audio: { mime_type: "audio/ogg; codecs=opus", id, voice: true } });
  await expect(page.getByTestId("ib-transcript")).toContainText("Heard by the assistant: parking hai kya salon ke paas?");
  await expect(thread.filter({ hasText: "Yes, there's parking behind the salon." })).toBeVisible();

  // A complaint: handed to the team.
  await script([{ calls: [{ name: "talk_to_human", arguments: { reason: "complaint about a past visit" } }] }, { text: "Sorry about that. Someone from the salon will reply here soon." }]);
  await say("Last time my colour was bad, I want to talk to someone");
  await expect(thread.filter({ hasText: "Someone from the salon will reply here soon." })).toBeVisible();
  const bot = page.getByTestId("ib-bot");
  await expect(bot).toContainText("Bot paused until");
  await bot.getByRole("button", { name: "Hand back to the bot" }).click();
  await expect(page.getByText("The bot answers Ravi Kumar again")).toBeVisible();
  await expect(bot).toContainText("The bot answers here");

  await page.goto(`${WEB}/calendar/${DAY}`);
  await expect(page.getByRole("button", { name: /Ravi Kumar, 11:00–11:30 · Cut/ })).toBeVisible();
});
