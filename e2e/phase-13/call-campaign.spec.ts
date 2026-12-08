// Phase 13 AI call campaigns (the campaign dialer): the Campaigns page offers "AI call", asks for the call's purpose
// instead of a subject and message, refuses to send until the salon has a Twilio number with a live AI agent, and once
// sent queues one call per consenting client (voice.dial places them; its own specs) and shows how the calls went. The
// receptionist and its number go straight into the E2E database (support adds numbers), and so does a call's end.
import { expect, test } from "@playwright/test";
import { post } from "../phase-6/fixtures";
import { sql } from "../support/db";
import { registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

let n = 0;
/** A number no other salon has (phone_numbers.e164 is unique across salons). */
const uniqueNumber = () => `+1438${String(process.pid % 1000).padStart(3, "0")}${String(Date.now() % 1000).padStart(3, "0")}${++n % 10}`;

test("an AI call campaign: its purpose, refused without a live receptionist, then sent; its calls are queued and counted", async ({ page }) => {
  const owner = await registerOwner(page);
  await post(page, owner.token, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+14165550301", optInMarketing: true });
  await post(page, owner.token, "/clients", { firstName: "Ben", lastName: "Fox", phone: "+14165550302" });
  await post(page, owner.token, "/clients", { firstName: "Cara", lastName: "Li", email: "cara@example.test", optInMarketing: true });

  await page.goto(`${WEB}/workflows/campaigns`);
  await page.getByRole("button", { name: "New campaign" }).first().click();
  const dialog = page.getByRole("dialog");
  await dialog.getByLabel("Name").fill("Spring open day");
  await dialog.getByRole("tab", { name: "AI call" }).click();
  await expect(dialog.getByLabel("Subject")).toHaveCount(0);
  await expect(dialog.getByLabel("Message")).toHaveCount(0);
  await expect(dialog.getByLabel("Start from a template")).toHaveCount(0);
  // No receptionist yet: it can't go out.
  await expect(dialog.getByText("AI calls need a Twilio number with a live AI agent (AI receptionist → Phone numbers).")).toBeVisible();
  const purpose = dialog.getByLabel("Purpose and instructions for the AI");
  await purpose.fill("Call {{first_name}} about the open day");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog.locator(".field-error")).toContainText("without {{words}}");
  await purpose.fill("x".repeat(1001));
  await expect(dialog.locator(".field-hint.over")).toContainText("1001 / 1000");
  await purpose.fill("Invite the client to our spring open day this Saturday, 10 to 4, and offer to book a free consultation.");
  await dialog.getByRole("button", { name: "Save campaign" }).click();
  await expect(dialog).toBeHidden();

  const card = page.getByRole("region", { name: "Spring open day" });
  await expect(card).toContainText("Draft");
  await expect(card).toContainText("AI call · Every client");
  await expect(card).toContainText("Invite the client to our spring open day");

  // The salon's receptionist goes live on a Twilio number.
  const [agent] = await sql<{ id: string }>("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [owner.tenantId]);
  await sql("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3)", [owner.tenantId, uniqueNumber(), agent!.id]);

  await card.getByRole("button", { name: "Send", exact: true }).click();
  const send = page.getByRole("dialog");
  await expect(send.getByTestId("cp-audience")).toContainText("Goes to 1 of 3 clients");
  await send.getByRole("button", { name: "Send to 1 client" }).click();
  await expect(send).toBeHidden();
  await expect(card).toContainText("Sent", { timeout: 15_000 });
  const stats = card.getByTestId("cp-stats");
  await expect(stats).toContainText(/To call\s*1/, { timeout: 15_000 });
  await expect(stats).toContainText(/Answered\s*0/);
  await expect(stats).toContainText(/Skipped\s*2/);
  await expect(stats).not.toContainText("Opened");

  const [campaign] = await sql<{ id: string }>("SELECT id FROM campaigns WHERE tenant_id = $1 AND name = 'Spring open day'", [owner.tenantId]);
  const rows = await sql<{ reason: string; source: string; status: string; dedupe_key: string; first_name: string }>(
    "SELECT o.reason::text AS reason, o.source, o.status::text AS status, o.dedupe_key, c.first_name FROM outbound_calls o JOIN clients c ON c.id = o.client_id WHERE o.tenant_id = $1 AND o.campaign_id = $2",
    [owner.tenantId, campaign!.id],
  );
  expect(rows).toEqual([expect.objectContaining({ reason: "CAMPAIGN", source: "campaign", status: "pending", first_name: "Asha" })]);
  expect(rows[0]!.dedupe_key).toMatch(new RegExp(`^campaign:${campaign!.id}:`));

  await card.getByRole("button", { name: "Results" }).click();
  const results = page.getByRole("dialog");
  await expect(results.getByTestId("cp-recipient")).toHaveCount(1);
  await expect(results.getByTestId("cp-recipient")).toContainText("Asha Rao");
  await expect(results.getByTestId("cp-recipient")).toContainText("+14165550301");
  await expect(results.getByTestId("cp-recipient")).toContainText("To call");
  await expect(results).toContainText("Skipped: 1 without consent to marketing, 1 with no phone number, 0 on the do-not-call registry, 0 left out when it was time to call.");
  await page.keyboard.press("Escape");

  // The call is answered and done (the dialler and the call save it): counted as answered.
  await sql("UPDATE outbound_calls SET status = 'completed', outcome = 'booked' WHERE campaign_id = $1", [campaign!.id]);
  await page.reload();
  await expect(page.getByRole("region", { name: "Spring open day" }).getByTestId("cp-stats")).toContainText(/Answered\s*1\s*100%/);
  await expect(page.getByRole("region", { name: "Spring open day" }).getByTestId("cp-stats")).toContainText(/To call\s*0/);

  // Review item 1: Stop calls. One more call is still to make: stopping cancels it; the campaign and its numbers stay.
  const [ben] = await sql<{ id: string }>("SELECT id FROM clients WHERE tenant_id = $1 AND first_name = 'Ben'", [owner.tenantId]);
  await sql("INSERT INTO outbound_calls (tenant_id, client_id, reason, source, campaign_id, dedupe_key, scheduled_at) VALUES ($1, $2, 'CAMPAIGN', 'campaign', $3, $4, now())", [owner.tenantId, ben!.id, campaign!.id, `campaign:${campaign!.id}:${ben!.id}`]);
  await page.reload();
  const sentCard = page.getByRole("region", { name: "Spring open day" });
  await expect(sentCard.getByTestId("cp-stats")).toContainText(/To call\s*1/);
  await sentCard.getByRole("button", { name: "Stop calls" }).click();
  const confirm = page.getByRole("dialog");
  await expect(confirm).toContainText("Stop the calls of Spring open day?");
  await confirm.getByRole("button", { name: "Stop calls" }).click();
  await expect(page.getByText("1 call cancelled")).toBeVisible();
  await expect(sentCard.getByTestId("cp-stats")).toContainText(/Cancelled\s*1/);
  await expect(sentCard.getByTestId("cp-stats")).toContainText(/To call\s*0/);
  await expect(sentCard.getByTestId("cp-stats")).toContainText(/Answered\s*1/);
  await expect(sentCard.getByRole("button", { name: "Stop calls" })).toHaveCount(0);
  expect((await sql<{ status: string; status_reason: string }>("SELECT status::text AS status, status_reason FROM outbound_calls WHERE client_id = $1", [ben!.id]))).toEqual([{ status: "cancelled", status_reason: "campaign stopped" }]);
});
