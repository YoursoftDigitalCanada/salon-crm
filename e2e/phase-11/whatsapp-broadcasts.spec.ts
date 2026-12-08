// Phase 11 WhatsApp broadcasts (PLAN.md §2I "Marketing broadcasts to segments with opt-in checks, 24h session-window
// rules, per-tenant messaging tier/quality tracking"; review log #70): the WhatsApp card shows the number's quality and
// Meta's daily limit; a WhatsApp campaign can't be sent until Meta approves its message ("Send to Meta"), then goes only
// to the client who opted in to WhatsApp, as the approved template. CHANNELS_MODE=fake plays Meta.
import { expect, test } from "@playwright/test";
import { post, setup } from "../phase-6/fixtures";
import { API, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a WhatsApp campaign waits for Meta's approval, then goes only to the client who opted in to WhatsApp", async ({ page, request }) => {
  const s = await setup(page);
  await page.goto(`${WEB}/settings/channels`);
  await page.getByRole("button", { name: "Connect WhatsApp" }).click();
  await expect(page.getByTestId("channel-whatsapp")).toContainText("Connected");
  const health = page.getByTestId("wa-health");
  await expect(health).toContainText("Up to 250 new conversations a day");
  await expect(health).toContainText("Quality: GREEN");
  const acct = (await (await request.get(`${API}/whatsapp/account`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { account: { wabaId: string; phoneNumberId: string } };
  const { wabaId, phoneNumberId } = acct.account;

  const mobile = `+1416555${String(Date.now() % 10_000).padStart(4, "0")}`;
  await post(page, s.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: mobile, optInWhatsapp: true, optInMarketing: true });
  await post(page, s.token, "/clients", { firstName: "Ben", lastName: "Fox", phone: "+14165550123", email: uniqueEmail("ben"), optInMarketing: true });

  await page.goto(`${WEB}/workflows/campaigns`);
  await page.getByRole("button", { name: "New campaign" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Colour week");
  await dialog.getByRole("tab", { name: "WhatsApp" }).click();
  // Ben may get marketing, but hasn't opted in to WhatsApp.
  await expect(dialog.getByTestId("cp-audience")).toContainText("Goes to 1 of 2 clients");
  await expect(dialog.getByTestId("cp-wa-limit")).toContainText("250 people a day; 0 used today.");
  await dialog.getByLabel("Message").fill("{{first_name}}, colour is 20% off this week!");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog.locator(".field-error")).toContainText("starts or ends with a word");
  await dialog.getByLabel("Message").fill("Hi {{first_name}}, colour is 20% off this week at {{salon}}!");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole("region", { name: "Colour week" });
  await expect(card.getByTestId("cp-wa")).toContainText("Not sent to Meta");
  await expect(card.getByRole("button", { name: "Send", exact: true })).toBeDisabled();
  await card.getByRole("button", { name: "Send to Meta" }).click();
  await expect(card.getByTestId("cp-wa")).toContainText("In review");

  // Meta approves it: the card knows at once, and it can go.
  const id = (((await (await request.get(`${API}/campaigns`, { headers: { authorization: `Bearer ${s.token}` } })).json()) as { data: { id: string; whatsapp: { name: string } }[] }).data)[0]!;
  expect((await request.post(`${API}/dev/whatsapp/template-review`, { data: { wabaId, name: id.whatsapp.name, language: "en", event: "APPROVED" } })).status()).toBe(200);
  await expect(card.getByTestId("cp-wa")).toContainText("Approved");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await send.getByRole("button", { name: "Send to 1 client" }).click();
  await expect(send).toBeHidden();
  await expect(card).toContainText("Sent", { timeout: 15_000 });
  await expect(card.getByTestId("cp-stats")).toContainText(/Sent\s*1/, { timeout: 15_000 });

  const sent = ((await (await request.get(`${API}/dev/channels?provider=whatsapp&account=${phoneNumberId}`)).json()) as { data: { body: { to?: string; template?: { name: string } } }[] }).data.map((c) => c.body);
  expect(sent.filter((b) => b.template?.name === id.whatsapp.name).map((b) => b.to)).toEqual([mobile.slice(1)]);
});
