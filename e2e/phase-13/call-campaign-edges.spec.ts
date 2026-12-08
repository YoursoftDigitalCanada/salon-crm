// QA edge cases for AI call campaigns in the browser: without a live receptionist the send is refused and says why;
// the API failing on send (500) shows the error and leaves the campaign a draft; a sent campaign's card and results
// show each way a call went.
import { expect, type Page, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { sql } from "../support/db";
import { type Owner, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

let n = 0;
const uniqueNumber = () => `+1439${String(process.pid % 1000).padStart(3, "0")}${String(Date.now() % 1000).padStart(3, "0")}${++n % 10}`;
const purpose = "Invite the client to our winter open day on Saturday and offer a free consultation.";

async function receptionist(owner: Owner, status = "live") {
  const [agent] = await sql<{ id: string }>("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', $2) RETURNING id", [owner.tenantId, status]);
  await sql("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3)", [owner.tenantId, uniqueNumber(), agent!.id]);
  return agent!.id;
}
async function voiceCampaign(page: Page, owner: Owner, name: string) {
  return post(page, owner.token, "/campaigns", { name, channel: "voice", body: purpose });
}
const callCount = async (campaignId: string) => (await sql<{ n: number }>("SELECT count(*)::int AS n FROM outbound_calls WHERE campaign_id = $1", [campaignId]))[0]!.n;

test("without a live AI receptionist an AI call campaign can't be sent: the dialog says why and the API's refusal is shown", async ({ page }) => {
  const owner = await registerOwner(page);
  await post(page, owner.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+14165550401", optInMarketing: true });
  const c = await voiceCampaign(page, owner, "No line yet");

  await page.goto(`${WEB}/workflows/campaigns`);
  const card = page.getByRole("region", { name: "No line yet" });
  await expect(card).toContainText("AI call · Every client");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await expect(send.getByText("AI calls need a Twilio number with a live AI agent (AI receptionist → Phone numbers).")).toBeVisible();
  await expect(send.getByTestId("cp-audience")).toHaveCount(0);
  await send.getByRole("button", { name: /^Send to/ }).click();
  await expect(send.getByText("AI calls need a Twilio number with a live AI agent first (AI receptionist → Phone numbers)")).toBeVisible();
  await expect(send).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(card).toContainText("Draft");
  expect(await callCount(c.id)).toBe(0);

  // A receptionist that is paused is no better.
  await receptionist(owner, "paused");
  await page.reload();
  await page.getByRole("region", { name: "No line yet" }).getByRole("button", { name: "Send", exact: true }).click();
  await expect(page.getByRole("dialog").getByText("AI calls need a Twilio number with a live AI agent (AI receptionist → Phone numbers).")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: /^Send to/ }).click();
  await expect(page.getByRole("dialog").getByText("AI calls need a Twilio number with a live AI agent first (AI receptionist → Phone numbers)")).toBeVisible();
  expect(await callCount(c.id)).toBe(0);
});

test("the API failing on send (500) shows the error, keeps the dialog open and the campaign a draft; sending again works", async ({ page }) => {
  const owner = await registerOwner(page);
  await post(page, owner.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+14165550411", optInMarketing: true });
  await receptionist(owner);
  const c = await voiceCampaign(page, owner, "Server trouble");

  let hits = 0;
  await page.route("**/api/v1/campaigns/*/send", async (route) => {
    hits++;
    await route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: "Something broke on our side. Try again." } }) });
  });
  await page.goto(`${WEB}/workflows/campaigns`);
  const card = page.getByRole("region", { name: "Server trouble" });
  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await expect(send.getByTestId("cp-audience")).toContainText("Goes to 1 of 1 client");
  const go = send.getByRole("button", { name: "Send to 1 client" });
  await go.click();
  await expect(send.getByRole("alert").or(send.locator(".alert")).filter({ hasText: "Something broke on our side. Try again." })).toBeVisible();
  await expect(send).toBeVisible();
  await expect(go).toBeEnabled();
  expect(hits).toBeGreaterThanOrEqual(1);
  expect(await callCount(c.id)).toBe(0);
  await page.keyboard.press("Escape");
  await expect(card).toContainText("Draft");

  await page.unroute("**/api/v1/campaigns/*/send");
  await card.getByRole("button", { name: "Send", exact: true }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Send to 1 client" }).click();
  await expect(page.getByRole("dialog")).toBeHidden();
  await expect(card).toContainText("Sent", { timeout: 15_000 });
  expect(await callCount(c.id)).toBe(1);
});

test("a sent AI call campaign's card and results show each way its calls went", async ({ page }) => {
  const owner = await registerOwner(page);
  const people: Array<[string, string]> = [
    ["Ana", "+14165550421"],
    ["Bo", "+14165550422"],
    ["Cy", "+14165550423"],
    ["Di", "+14165550424"],
    ["Ed", "+14165550425"],
    ["Flo", "+14165550426"],
  ];
  for (const [first, phone] of people) await post(page, owner.token, "/clients", { firstName: first, lastName: "Lee", phone, optInMarketing: true });
  // Left out when it goes out: no consent, no phone.
  await post(page, owner.token, "/clients", { firstName: "Gus", lastName: "Lee", phone: "+14165550427" });
  await post(page, owner.token, "/clients", { firstName: "Hal", lastName: "Lee", email: "hal@example.test", optInMarketing: true });
  await receptionist(owner);
  const c = await voiceCampaign(page, owner, "Winter open day");
  await post(page, owner.token, `/campaigns/${c.id}/send`, {});
  await expect.poll(async () => (await sql<{ status: string }>("SELECT status::text AS status FROM campaigns WHERE id = $1", [c.id]))[0]!.status, { timeout: 15_000 }).toBe("sent");
  expect(await callCount(c.id)).toBe(6);

  const set = (first: string, change: string) =>
    sql(`UPDATE outbound_calls o SET ${change} FROM clients k WHERE k.id = o.client_id AND o.campaign_id = $1 AND k.first_name = $2`, [c.id, first]);
  await set("Ana", "status = 'completed', outcome = 'booked'");
  await set("Bo", "status = 'completed', outcome = 'voicemail', status_reason = 'voicemail: machine_end_beep'");
  await set("Cy", "status = 'failed', status_reason = 'no-answer (attempt 3 of 3)'");
  await set("Di", "status = 'failed', status_reason = 'Twilio: invalid number'");
  await set("Ed", "status = 'skipped', status_reason = 'The client unsubscribed'");
  // Flo: still to call.

  await page.goto(`${WEB}/workflows/campaigns`);
  const card = page.getByRole("region", { name: "Winter open day" });
  await expect(card).toContainText("Sent");
  const stats = card.getByTestId("cp-stats");
  await expect(stats.locator('[data-stat="answered"]')).toContainText(/Answered\s*1\s*25%/);
  await expect(stats.locator('[data-stat="voicemail"]')).toContainText(/Voicemail\s*1/);
  await expect(stats.locator('[data-stat="noAnswer"]')).toContainText(/No answer\s*1/);
  await expect(stats.locator('[data-stat="failed"]')).toContainText(/Failed\s*1/);
  // 1 without consent + 1 with no phone at send time + 1 left out by the dialler.
  await expect(stats.locator('[data-stat="skipped"]')).toContainText(/Skipped\s*3/);
  await expect(stats.locator('[data-stat="toCall"]')).toContainText(/To call\s*1/);
  await expect(stats).not.toContainText("Opened");
  await expect(stats).not.toContainText("Clicked");

  await card.getByRole("button", { name: "Results" }).click();
  const results = page.getByRole("dialog");
  const rows = results.getByTestId("cp-recipient");
  await expect(rows).toHaveCount(6);
  const row = (name: string) => rows.filter({ hasText: `${name} Lee` });
  await expect(row("Ana")).toContainText("Answered");
  await expect(row("Bo")).toContainText("Voicemail");
  await expect(row("Bo")).toContainText("voicemail: machine_end_beep");
  await expect(row("Cy")).toContainText("No answer");
  await expect(row("Cy")).toContainText("no-answer (attempt 3 of 3)");
  await expect(row("Di")).toContainText("Failed");
  await expect(row("Di")).toContainText("Twilio: invalid number");
  await expect(row("Ed")).toContainText("Skipped");
  await expect(row("Ed")).toContainText("The client unsubscribed");
  await expect(row("Flo")).toContainText("To call");
  await expect(row("Flo")).toContainText("+14165550426");
  await expect(results).toContainText("Skipped: 1 without consent to marketing, 1 with no phone number, 0 on the do-not-call registry, 1 left out when it was time to call.");
  await expect(results).not.toContainText("Opens are counted");
});
