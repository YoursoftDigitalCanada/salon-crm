// Phase 13 pages (PLAN.md §2O, §8 "AI Agent · Calls · Phone numbers · Knowledge base", the rail item "AI & Calls",
// the client profile's Calls tab and "Call with AI") against the production builds. Calls, numbers and receptionists
// the app can't make from these pages yet (the voice service writes calls, support adds numbers) go straight into the
// E2E database.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, type Owner, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const headers = (token: string) => ({ authorization: `Bearer ${token}`, origin: WEB });
async function post<T = { id: string }>(page: Page, owner: Owner, path: string, data: unknown): Promise<T> {
  const r = await page.request.post(`${API}${path}`, { headers: headers(owner.token), data });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}
let n = 0;
/** A number no other salon has (phone_numbers.e164 is unique across salons). */
const uniqueNumber = () => `+1437${String(process.pid % 1000).padStart(3, "0")}${String(Date.now() % 1000).padStart(3, "0")}${++n % 10}`;

async function receptionist(tenantId: string, name = "Maya") {
  const [a] = await sql<{ id: string }>("INSERT INTO agents (tenant_id, name, status) VALUES ($1, $2, 'live') RETURNING id", [tenantId, name]);
  return a!.id;
}

test.describe("AI & Calls", () => {
  test("the rail opens Calls: empty at first, then a call with its summary and transcript in the drawer", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.goto(`${WEB}/`);
    await page.getByRole("navigation", { name: "Main" }).getByRole("button", { name: "AI & Calls" }).click();
    await expect(page).toHaveURL(`${WEB}/ai`);
    await expect(page.getByText("No calls yet")).toBeVisible();
    await expect(page.getByRole("tablist", { name: "AI & Calls" }).getByRole("tab")).toHaveText(["Calls", "AI receptionist", "Phone numbers", "Knowledge base"]);

    const agentId = await receptionist(owner.tenantId);
    const [client] = await sql<{ id: string }>("INSERT INTO clients (tenant_id, first_name, last_name, phone_e164) VALUES ($1, 'Priya', 'Shah', '+919800000011') RETURNING id", [owner.tenantId]);
    const [c] = await sql<{ id: string }>(
      "INSERT INTO calls (tenant_id, agent_id, client_id, direction, from_e164, to_e164, provider, status, started_at, duration_s) VALUES ($1, $2, $3, 'inbound', '+919800000011', '+14165550100', 'twilio', 'completed', now(), 95) RETURNING id",
      [owner.tenantId, agentId, client!.id],
    );
    await sql(
      "INSERT INTO call_transcript_segments (tenant_id, call_id, speaker, text, start_ms, end_ms) VALUES ($1, $2, 'agent', 'Thanks for calling!', 0, 1500), ($1, $2, 'caller', 'A haircut tomorrow please.', 1800, 3600)",
      [owner.tenantId, c!.id],
    );
    await sql("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome) VALUES ($1, $2, 'Booked a haircut for tomorrow.', 'positive', 'booked')", [owner.tenantId, c!.id]);

    await page.reload();
    const row = page.getByTestId("call-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("Priya Shah");
    await expect(row).toContainText("1:35");
    await expect(row).toContainText("Completed");
    await expect(row).toContainText("Booked");

    // Filters: an outgoing-only view has none of it.
    await page.getByRole("tab", { name: "Outgoing" }).click();
    await expect(page.getByText("No calls match these filters")).toBeVisible();
    await page.getByRole("button", { name: "Clear filters" }).click();

    await page.getByTestId("call-row").click();
    const drawer = page.getByRole("dialog", { name: "Priya Shah" });
    await expect(drawer.getByTestId("call-summary")).toHaveText("Booked a haircut for tomorrow.");
    await expect(drawer.getByTestId("call-transcript")).toContainText("Thanks for calling!");
    await expect(drawer.getByTestId("call-transcript")).toContainText("A haircut tomorrow please.");
  });

  test("says so when the calls can't be loaded", async ({ page }) => {
    await registerOwner(page);
    await page.route(/\/api\/v1\/calls\?/, (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "UNAVAILABLE", message: "Calls are unavailable right now" } }) }));
    await page.goto(`${WEB}/ai`);
    await expect(page.getByRole("alert")).toHaveText(/Calls are unavailable right now/, { timeout: 15_000 });
    await expect(page.getByText("No calls yet")).toHaveCount(0);
  });

  test("AI receptionist: add one from the empty page, change it, and the test call is here", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.goto(`${WEB}/ai/agent`);
    await expect(page.getByText("No AI receptionist yet")).toBeVisible();
    await page.getByRole("button", { name: "Add receptionist" }).first().click();
    const add = page.getByRole("dialog", { name: "Add receptionist" });
    await add.getByRole("textbox", { name: "Name" }).fill("Maya");
    await add.getByRole("button", { name: "Add", exact: true }).click();

    const form = page.getByTestId("agent-form");
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue("Maya");
    await form.getByRole("textbox", { name: "Greeting" }).fill("Namaste, thanks for calling!");
    await form.getByRole("combobox", { name: "Language" }).selectOption("hi");
    await form.getByRole("combobox", { name: "Status" }).selectOption("live");
    // A transfer number not in international format stays on the field.
    await form.getByRole("textbox", { name: "Transfer number" }).fill("98000 00002");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Use international format, e.g. +919876543210")).toBeVisible();
    await form.getByRole("textbox", { name: "Transfer number" }).fill("+919800000002");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Maya saved")).toBeVisible();
    await expect
      .poll(async () => (await sql("SELECT greeting, language, status, transfer_number FROM agents WHERE tenant_id = $1", [owner.tenantId]))[0])
      .toEqual({ greeting: "Namaste, thanks for calling!", language: "hi", status: "live", transfer_number: "+919800000002" });

    // The Settings test call card, on the same page.
    await expect(page.getByTestId("ai-test-call")).toContainText("Maya");
    await expect(page.getByRole("button", { name: "Start test call" })).toBeVisible();
  });

  test("Phone numbers: empty at first; a number's mode needs the salon line, then saves", async ({ page }) => {
    const owner = await registerOwner(page);
    await page.goto(`${WEB}/ai/numbers`);
    await expect(page.getByText("No phone numbers yet")).toBeVisible();

    await receptionist(owner.tenantId);
    const e164 = uniqueNumber();
    const [num] = await sql<{ id: string }>("INSERT INTO phone_numbers (tenant_id, provider, e164) VALUES ($1, 'twilio', $2) RETURNING id", [owner.tenantId, e164]);
    await page.reload();
    const row = page.getByTestId("number-row");
    await expect(row).toContainText(e164);
    await expect(row.getByTestId("number-mode")).toHaveText("Every call");
    await expect(row).toContainText("No receptionist");

    await row.getByRole("button", { name: `Edit ${e164}` }).click();
    const dialog = page.getByRole("dialog", { name: e164 });
    await dialog.getByRole("combobox", { name: "When the AI answers" }).selectOption("no_answer");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog.getByText("Enter the salon line to put calls through to")).toBeVisible();
    await dialog.getByRole("textbox", { name: "Salon line" }).fill("+14165550123");
    await dialog.getByRole("combobox", { name: "Receptionist" }).selectOption({ label: "Maya" });
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(row.getByTestId("number-mode")).toHaveText("When nobody picks up");
    await expect(row).toContainText("+14165550123");
    await expect(row).toContainText("Maya");
    expect((await sql("SELECT mode, forward_to FROM phone_numbers WHERE id = $1", [num!.id]))[0]).toEqual({ mode: "no_answer", forward_to: "+14165550123" });
  });

  test("Knowledge base: Sync now brings it up to date; an FAQ added reaches what the AI knows", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/ai/knowledge`);
    await expect(page.getByText("No FAQs yet")).toBeVisible();
    await page.getByRole("button", { name: "Sync now" }).click();
    await expect(page.getByText("Knowledge is up to date")).toBeVisible();
    await expect(page.getByTestId("kb-status")).toHaveText("Up to date", { timeout: 15_000 });
    await expect(page.getByTestId("kb-sync")).toContainText("Last synced");
    await expect(page.getByTestId("kb-document").filter({ hasText: "Booking policies" })).toBeVisible();

    await page.getByRole("button", { name: "Add FAQ" }).first().click();
    const dialog = page.getByRole("dialog", { name: "Add FAQ" });
    await dialog.getByRole("textbox", { name: "Question" }).fill("Do you have parking?");
    await dialog.getByRole("textbox", { name: "Answer" }).fill("Yes, free parking behind the salon.");
    await dialog.getByRole("button", { name: "Add FAQ" }).click();
    await expect(page.getByTestId("faq")).toContainText("Do you have parking?");
    // The save queues a sync by itself; the page follows it.
    const doc = page.getByTestId("kb-document").filter({ hasText: "Do you have parking?" });
    await expect(doc).toBeVisible({ timeout: 20_000 });
    await doc.getByRole("button", { name: "Show" }).click();
    await expect(doc).toContainText("Answer: Yes, free parking behind the salon.");
  });
});

test.describe("Review fixes", () => {
  test("Numbers: a mode the AI answers needs a live receptionist; draft and paused ones are labelled and can't be picked", async ({ page }) => {
    const owner = await registerOwner(page);
    await receptionist(owner.tenantId, "Maya");
    await sql("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Dev', 'draft'), ($1, 'Rest', 'paused')", [owner.tenantId]);
    const e164 = uniqueNumber();
    await sql("INSERT INTO phone_numbers (tenant_id, provider, e164, mode, forward_to) VALUES ($1, 'twilio', $2, 'forward_only', '+14165550123')", [owner.tenantId, e164]);
    await page.goto(`${WEB}/ai/numbers`);
    await page.getByRole("button", { name: `Edit ${e164}` }).click();
    const dialog = page.getByRole("dialog", { name: e164 });
    await dialog.getByRole("combobox", { name: "When the AI answers" }).selectOption("ai_always");
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog.getByText("Pick a receptionist to answer calls on this number.")).toBeVisible();
    const picker = dialog.getByRole("combobox", { name: "Receptionist" });
    await expect(picker.getByRole("option", { name: "Dev (Draft)" })).toBeDisabled();
    await expect(picker.getByRole("option", { name: "Rest (Paused)" })).toBeDisabled();
    await picker.selectOption({ label: "Maya" });
    await dialog.getByRole("button", { name: "Save changes" }).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByTestId("number-row").getByTestId("number-mode")).toHaveText("Every call");
  });

  test("AI receptionist: removing one that answers a number says which; no tools and odd hours are stopped before saving", async ({ page }) => {
    const owner = await registerOwner(page);
    const agentId = await receptionist(owner.tenantId, "Maya");
    const e164 = uniqueNumber();
    await sql("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3)", [owner.tenantId, e164, agentId]);
    await sql("UPDATE agents SET vad_config = $2 WHERE id = $1", [agentId, JSON.stringify({ mode: "server_vad", threshold: 0.7, prefixPaddingMs: 250, silenceDurationMs: 600 })]);
    await page.goto(`${WEB}/ai/agent`);
    const form = page.getByTestId("agent-form");
    await expect(form.getByRole("textbox", { name: "Name" })).toHaveValue("Maya");

    await form.getByRole("textbox", { name: "Call about an unanswered reminder after (hours)" }).fill("four");
    await form.getByRole("checkbox", { name: "Everything" }).uncheck();
    for (const box of await form.locator(".st-switch.slim input[type=checkbox]").all()) await box.uncheck();
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Enter a whole number of hours, or leave it empty.")).toBeVisible();
    await expect(form.getByText("Pick at least one tool, or turn on “Everything”.")).toBeVisible();
    await form.getByRole("textbox", { name: "Call about an unanswered reminder after (hours)" }).fill("6");
    await form.getByRole("checkbox", { name: "Everything" }).check();
    await form.getByRole("textbox", { name: "Pause before replying (ms)" }).fill("800");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Maya saved")).toBeVisible();
    // The settings the page doesn't show are kept.
    await expect
      .poll(async () => (await sql("SELECT vad_config, reminder_call_after_hours FROM agents WHERE id = $1", [agentId]))[0])
      .toEqual({ vad_config: { mode: "server_vad", threshold: 0.7, prefixPaddingMs: 250, silenceDurationMs: 800 }, reminder_call_after_hours: 6 });

    await page.getByRole("button", { name: "Remove receptionist" }).click();
    const confirm = page.getByRole("dialog").filter({ hasText: "Maya" });
    await confirm.getByRole("button", { name: "Remove receptionist" }).click();
    await expect(confirm.getByRole("alert")).toContainText(`Maya still answers ${e164}`);
    expect((await sql("SELECT deleted_at FROM agents WHERE id = $1", [agentId]))[0]).toEqual({ deleted_at: null });
  });
});

test.describe("Client profile", () => {
  test("the Calls tab is empty at first; Call with AI queues a call that shows there", async ({ page }) => {
    const owner = await registerOwner(page);
    const c = await post(page, owner, "/clients", { firstName: "Meera", lastName: "Iyer", phone: "+919800000012" });
    await page.goto(`${WEB}/contacts/${c.id}`);
    await expect(page.getByRole("heading", { name: "Meera Iyer", level: 1 })).toBeVisible();
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Calls" }).click();
    await expect(page.getByText("No calls yet")).toBeVisible();

    await page.getByRole("button", { name: "Call with AI" }).click();
    const dialog = page.getByRole("dialog", { name: "Call with AI" });
    await dialog.getByRole("combobox", { name: "Why" }).selectOption("REBOOK_DUE");
    await dialog.getByRole("button", { name: "Queue the call" }).click();
    await expect(page.getByText("Call to Meera Iyer queued")).toBeVisible();
    await expect(page.getByTestId("queued-call")).toContainText("Time to rebook");
    const rows = await sql<{ reason: string; status: string; source: string }>("SELECT reason, status, source FROM outbound_calls WHERE tenant_id = $1 AND client_id = $2", [owner.tenantId, c.id]);
    expect(rows).toEqual([{ reason: "REBOOK_DUE", status: "pending", source: "manual" }]);

    // Asking again for the same reason queues nothing new.
    await page.getByRole("button", { name: "Call with AI" }).click();
    await dialog.getByRole("combobox", { name: "Why" }).selectOption("REBOOK_DUE");
    await dialog.getByRole("button", { name: "Queue the call" }).click();
    await expect(page.getByText("A call to Meera Iyer for this reason is already queued.")).toBeVisible();
    await expect(page.getByTestId("queued-call")).toHaveCount(1);
    expect(await sql("SELECT count(*)::int AS n FROM outbound_calls WHERE client_id = $1", [c.id])).toEqual([{ n: 1 }]);
  });

  test("the Calls tab pages a client's calls", async ({ page }) => {
    const owner = await registerOwner(page);
    const c = await post(page, owner, "/clients", { firstName: "Asha", lastName: "Rao", phone: "+919800000013" });
    await sql(
      "INSERT INTO calls (tenant_id, client_id, direction, from_e164, to_e164, provider, status, created_at) SELECT $1, $2, 'inbound', '+919800000013', '+14165550100', 'twilio', 'completed', now() - (g || ' minutes')::interval FROM generate_series(1, 30) g",
      [owner.tenantId, c.id],
    );
    await page.goto(`${WEB}/contacts/${c.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Calls" }).click();
    await expect(page.getByTestId("client-call")).toHaveCount(25);
    await expect(page.getByText("Page 1 of 2")).toBeVisible();
    await page.getByRole("button", { name: "Next" }).click();
    await expect(page.getByTestId("client-call")).toHaveCount(5);
    await expect(page.getByText("Page 2 of 2")).toBeVisible();
  });
});
