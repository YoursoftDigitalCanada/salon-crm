// Phase 18E: WhatsApp through the salon's own Twilio account (Settings → Channels). The owner picks Twilio, connects
// with the keys its texts already use, copies the webhook URL, maps a message to a Content template and sends a test
// WhatsApp; Meta-only features say they aren't available. A client's WhatsApp, posted and signed as Twilio does, lands
// in the Inbox and the reply goes back through Twilio. CHANNELS_MODE=fake stands in for Twilio.
import { createHmac, randomBytes } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const SENDER = "+14165550199";
/** Twilio's X-Twilio-Signature: base64 HMAC-SHA1 of the URL followed by each sorted parameter's name and value. */
const sign = (authToken: string, url: string, params: Record<string, string>) =>
  createHmac("sha1", authToken)
    .update(url + Object.keys(params).sort().map((k) => k + params[k]).join(""))
    .digest("base64");
const sent = async (page: Page, sid: string) =>
  ((await (await page.request.get(`${API}/dev/channels?provider=twilio&account=${sid}`)).json()).data as { body: Record<string, string> }[]).filter((c) => String(c.body.To ?? "").startsWith("whatsapp:"))
    .reverse(); // the stand-in lists the newest first

test("an owner connects WhatsApp through Twilio, maps a Content template, sends a test, and answers a client in the Inbox", async ({ page }) => {
  const owner = await registerOwner(page);
  const sid = `AC${randomBytes(16).toString("hex")}`;
  const authToken = randomBytes(16).toString("hex");
  // The texts' Twilio account, which WhatsApp can reuse without the token coming back to the browser.
  await post(page, owner.token, "/channels/sms", { channel: "sms", provider: "twilio", accountSid: sid, authToken, from: "+16475550123" }, "put");

  await page.goto(`${WEB}/settings/channels`);
  const provider = page.getByTestId("wa-provider");
  await provider.getByRole("tab", { name: "Twilio" }).click();
  await expect(page.getByTestId("wa-twilio-unsupported")).toContainText("Not available through Twilio: Meta's catalog, WhatsApp Flows");
  await expect(page.getByTestId("wa-twilio-inbound-url")).toHaveText(new RegExp(`/api/v1/hooks/whatsapp-twilio/${owner.tenantId}$`));
  // Reuse is on (the texts' account exists): only the sender is asked for.
  await expect(page.getByTestId("wa-twilio-reuse").getByRole("switch")).toHaveAttribute("aria-checked", "true");
  // (The texts' own Twilio form, further down the page, has an Account SID field of its own.)
  const connect = page.getByRole("form", { name: "Connect Twilio WhatsApp" });
  await expect(connect.getByLabel("Account SID")).toHaveCount(0);
  await connect.getByLabel("WhatsApp sender (number or Messaging Service SID)").fill(SENDER);
  await connect.getByRole("button", { name: "Connect Twilio WhatsApp" }).click();
  const row = page.getByTestId("channel-whatsapp-twilio");
  await expect(row).toContainText(SENDER);
  await expect(row).toContainText(`AC…${sid.slice(-4)}`);
  await expect(page.getByTestId("wa-provider-locked")).toContainText("WhatsApp goes through your Twilio account");
  expect(await page.content()).not.toContain(authToken);

  // A Content template for booking confirmations, with the words behind {{1}} and {{2}}.
  const hx = `HX${randomBytes(16).toString("hex")}`;
  const confirmed = page.getByTestId("wa-content-booking_confirmed");
  await confirmed.getByRole("textbox").first().fill(hx);
  await confirmed.getByRole("textbox").nth(1).fill("first_name, time");
  await page.getByRole("button", { name: "Save templates" }).click();
  await expect(page.getByTestId("wa-twilio-content")).toContainText("Saved.");
  const view = (await (await page.request.get(`${API}/whatsapp/twilio`, { headers: { authorization: `Bearer ${owner.token}` } })).json()) as { content: Record<string, unknown>; inboundUrl: string };
  expect(view.content).toEqual({ booking_confirmed: { contentSid: hx, variables: ["first_name", "time"] } });

  // The test WhatsApp.
  const testForm = page.getByRole("form", { name: "Send test WhatsApp" });
  await testForm.getByLabel("Send it to").fill("+14165550100");
  await testForm.getByRole("button", { name: "Send test WhatsApp" }).click();
  await expect(page.getByText("Test WhatsApp sent to +14165550100.")).toBeVisible();
  expect((await sent(page, sid)).at(-1)!.body).toMatchObject({ To: "whatsapp:+14165550100", From: `whatsapp:${SENDER}` });

  // Meta's template screen points to the Twilio mapping instead.
  await page.goto(`${WEB}/workflows/templates`);
  await page.getByLabel("Channel").selectOption("whatsapp");
  await expect(page.getByText("Your salon sends WhatsApp through Twilio")).toBeVisible();

  // A client writes on WhatsApp: Twilio posts it, signed with the salon's token over the webhook URL.
  const from = `+1416${String(Date.now() % 10_000_000).padStart(7, "0")}`;
  const params = { AccountSid: sid, MessageSid: `SM${randomBytes(16).toString("hex")}`, From: `whatsapp:${from}`, To: `whatsapp:${SENDER}`, Body: "Can I come at 3?", ProfileName: "Maya", NumMedia: "0" };
  const bad = await page.request.post(`${API}/hooks/whatsapp-twilio/${owner.tenantId}`, { headers: { "x-twilio-signature": sign(randomBytes(16).toString("hex"), view.inboundUrl, params) }, form: params });
  expect(bad.status()).toBe(401);
  const ok = await page.request.post(`${API}/hooks/whatsapp-twilio/${owner.tenantId}`, { headers: { "x-twilio-signature": sign(authToken, view.inboundUrl, params) }, form: params });
  expect(ok.status(), await ok.text()).toBe(200);

  await page.goto(`${WEB}/inbox`);
  const item = page.getByTestId("ib-item").filter({ hasText: "Can I come at 3?" });
  await expect(item).toContainText("WhatsApp");
  await item.click();
  await expect(page.getByTestId("wa-window")).toContainText("WhatsApp: you can reply until");
  await page.getByRole("textbox", { name: "Reply to Maya" }).fill("Yes, see you at 3");
  await page.getByRole("button", { name: "Send", exact: true }).click();
  await expect.poll(async () => (await sent(page, sid)).at(-1)?.body.Body).toBe("Yes, see you at 3");
  expect((await sent(page, sid)).at(-1)!.body.To).toBe(`whatsapp:${from}`);
});
