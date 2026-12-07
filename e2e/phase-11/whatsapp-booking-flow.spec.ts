// Phase 11 booking in WhatsApp (PLAN.md review log #60): the owner connects WhatsApp and sets up the booking form in
// Settings → Channels; a new client writes "Hi", gets the menu, taps Book and books a cut with Asha through the Flow's
// screens (live times from our encrypted endpoint), ticking WhatsApp updates. The booking shows in the calendar.
// CHANNELS_MODE=fake plays Meta: the client's messages arrive as Meta's signed webhook, and /dev/whatsapp/flow plays
// the WhatsApp app (seals each screen's request with the salon's public key, signs it, opens the answer).
import { createHmac } from "node:crypto";
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { DAY, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const APP_SECRET = "fake-meta-app-secret-for-tests";

test("set up booking in WhatsApp, then a client books from \"Hi\" through the Flow", async ({ page, request }) => {
  const s = await salon(page, "WhatsApp Flow Salon");
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const flowRow = page.getByTestId("whatsapp-booking-flow");
  await expect(flowRow).toContainText("Not set up");
  await expect(flowRow).toContainText("Off");
  await flowRow.getByRole("button", { name: "Set up" }).click();
  await expect(flowRow).toContainText("On");
  await expect(flowRow).toContainText('Clients who write "Hi" get your menu');
  await expect(flowRow.getByRole("button", { name: "Set up again" })).toBeVisible();

  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;
  const mobile = `+91${phone()}`;
  const say = async (message: Record<string, unknown>) => {
    const payload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [{ id: wabaId, changes: [{ field: "messages", value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550000000", phone_number_id: phoneNumberId }, contacts: [{ profile: { name: "Ravi Kumar" }, wa_id: mobile.slice(1) }], messages: [{ from: mobile.slice(1), id: `wamid.e2e.flow.${Math.random()}`, timestamp: String(Math.floor(Date.now() / 1000)), ...message }] } }] }],
    });
    const r = await request.post(`${API}/hooks/whatsapp`, { headers: { "content-type": "application/json", "x-hub-signature-256": `sha256=${createHmac("sha256", APP_SECRET).update(payload).digest("hex")}` }, data: payload });
    expect(r.status()).toBe(200);
  };
  /** What the salon's number has sent this client, oldest first, once there are `count`. */
  const sent = async (count: number) => {
    for (let i = 0; i < 50; i++) {
      const calls = (await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: { method: string; body: Record<string, any> }[] }; // eslint-disable-line @typescript-eslint/no-explicit-any -- Meta request bodies
      const mine = calls.data.filter((c) => c.method === "messages" && c.body.to === mobile.slice(1)).reverse();
      if (mine.length >= count) return mine.map((c) => c.body);
      await page.waitForTimeout(100);
    }
    throw new Error(`no ${count} WhatsApp messages to the client`);
  };
  const app = async (body: Record<string, unknown>) => {
    const r = await request.post(`${API}/dev/whatsapp/flow`, { data: { phoneNumberId, ...body } });
    expect(r.status()).toBe(200);
    const out = (await r.json()) as { status: number; body: { screen: string; data: Record<string, any> } }; // eslint-disable-line @typescript-eslint/no-explicit-any -- the Flow's screen data
    expect(out.status).toBe(200);
    return out.body;
  };

  await say({ type: "text", text: { body: "Hi" } });
  const [menu] = await sent(1);
  expect(menu!.interactive.type).toBe("list");
  await say({ type: "interactive", interactive: { type: "list_reply", list_reply: { id: "menu:book", title: "Book" } } });
  const flowMsg = (await sent(2))[1]!;
  expect(flowMsg.interactive.type).toBe("flow");
  const flowToken = flowMsg.interactive.action.parameters.flow_token as string;

  const first = await app({ action: "INIT", flowToken });
  expect(first.screen).toBe("SERVICES");
  const when = await app({ action: "data_exchange", screen: "SERVICES", flowToken, data: { step: "services", services: [s.cut] } });
  expect(when.data.staff.map((x: { title: string }) => x.title)).toEqual(["Anyone available", "Asha", "Bela"]);
  const times = await app({ action: "data_exchange", screen: "WHEN", flowToken, data: { step: "times", service_ids: [s.cut], staff: s.asha, date: DAY } });
  const ten = (times.data.times as { id: string; title: string }[]).find((x) => x.title.startsWith("10:00"))!;
  const confirm = await app({ action: "data_exchange", screen: "WHEN", flowToken, data: { step: "confirm", service_ids: [s.cut], staff: s.asha, date: DAY, time: ten.id } });
  expect(confirm.screen).toBe("CONFIRM");
  expect(confirm.data.ask_name).toBe(true);
  const done = await app({ action: "data_exchange", screen: "CONFIRM", flowToken, data: { step: "book", service_ids: [s.cut], staff: s.asha, starts_at: confirm.data.starts_at, name: "Ravi Kumar", opt_in: true } });
  expect(done.screen).toBe("SUCCESS");
  expect((await sent(3))[2]!.text.body).toMatch(/^Booked! WhatsApp Flow Salon, .*10:00.*: Cut\. Change or cancel: http/);
  const [c] = await sql<{ opt_in_whatsapp: boolean }>("SELECT opt_in_whatsapp FROM clients WHERE phone_e164 = $1", [mobile]);
  expect(c!.opt_in_whatsapp).toBe(true);

  await page.goto(`${WEB}/calendar/${DAY}`);
  await expect(page.getByRole("button", { name: /Ravi Kumar, 10:00–10:30 · Cut/ })).toBeVisible();
});
