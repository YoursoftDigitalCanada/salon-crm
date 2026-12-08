// Phase 11 package and membership reminders (PLAN.md §2I "package expiry, membership renewal" nudges; review log #67):
// the owner turns on the ready-made "Package running out" workflow (7 days before). A client's package with 2 sessions
// left ends in 5 days: the daily scan (from 09:00 in the salon's zone; run here through the dev endpoint) sends the
// reminder with the salon's details and an unsubscribe link, and the run log shows it. In the builder the reminder
// comes with its own trigger and the days before it ends, 1 to 60.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { call, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

/** The instant of a local time in the salon's zone (India in these fixtures) on a day. */
const ist = (day: string, hhmm: string) => new Date(`${day}T${hhmm}:00+05:30`);
const shift = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

test("a package with sessions left runs out soon: the client is reminded once", async ({ page, request }) => {
  const s = await salon(page, "Package Salon");

  await page.goto(`${WEB}/workflows`);
  const card = page.getByRole("region", { name: "Package running out" });
  await expect(card).toContainText("7 days before a package ends");
  await expect(card).toContainText("Send: Package running out");
  // A notice about the client's own package isn't marketing (CASL s.6(6)(d)); the rebooking reminder is.
  await expect(card).not.toContainText("Marketing");
  await expect(page.getByRole("region", { name: "Time to rebook" })).toContainText("Marketing");
  await expect(page.getByRole("region", { name: "Membership ending" })).toContainText("7 days before a membership ends");
  await page.getByRole("switch", { name: "Turn on Package running out" }).click();
  await expect(page.getByRole("switch", { name: "Turn off Package running out" })).toHaveAttribute("aria-checked", "true");

  // The client's "5 Haircuts", 2 sessions left, ends in 5 days.
  const client = await call(page, s.token, "/clients", { firstName: "Ravi", lastName: "Menon", phone: `+91${phone()}` });
  const [t] = await sql<{ id: string }>("SELECT id FROM tenants WHERE slug = $1", [s.slug]);
  const [p] = await sql<{ id: string }>("INSERT INTO packages (tenant_id, name, price, validity_days, items) VALUES ($1, '5 Haircuts', 2000, 90, $2) RETURNING id", [
    t!.id,
    JSON.stringify([{ serviceId: s.cut, qty: 5 }]),
  ]);
  const today = new Date().toISOString().slice(0, 10);
  await sql("INSERT INTO client_packages (tenant_id, client_id, package_id, remaining, expires_at) VALUES ($1, $2, $3, $4, $5)", [
    t!.id,
    client.id,
    p!.id,
    JSON.stringify([{ serviceId: s.cut, name: "Cut", total: 5, left: 2 }]),
    ist(shift(today, 5), "18:00"),
  ]);

  // The daily scan at 11:00 in the salon's zone, twice: one reminder.
  for (let i = 0; i < 2; i++) expect((await request.post(`${API}/dev/workflows/daily`, { data: { at: ist(today, "11:00").toISOString() } })).status()).toBe(200);
  const sent = await sql<{ channel: string; body: string }>("SELECT channel, body FROM notification_log WHERE client_id = $1 AND event = 'package_expiring'", [client.id]);
  expect(sent).toHaveLength(1);
  expect(sent[0]!.channel).toBe("sms");
  expect(sent[0]!.body).toMatch(/^Hi Ravi, your 5 Haircuts at Package Salon ends on .+ and you still have 2 sessions\. Book soon/);
  expect(sent[0]!.body).toMatch(/\nUnsubscribe: /);

  await page.getByRole("button", { name: "Actions for Package running out" }).click();
  await page.getByRole("menuitem", { name: "Run log" }).click();
  const run = page.getByRole("dialog").getByTestId("wf-run");
  await expect(run).toContainText("Ravi Menon");
  await expect(run).toContainText("Send: Package running out: sent by Text");
  await page.getByRole("dialog").getByRole("button", { name: "Close" }).first().click();

  // The builder: the reminder comes with its trigger and the days before the end.
  await page.getByRole("button", { name: "Create workflow" }).click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByLabel("Message").locator("option", { hasText: "Package running out" })).toHaveCount(0);
  await dialog.getByRole("radio", { name: "A package is running out" }).click();
  await expect(dialog.getByLabel("Message")).toHaveValue("package_expiring");
  await expect(dialog.getByLabel("Days before it ends")).toHaveValue("7");
  await expect(dialog.getByText("for packages with sessions left; once per package")).toBeVisible();
  await dialog.getByLabel("Name").fill("Last call");
  await dialog.getByLabel("Days before it ends").fill("61");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog.getByText("How many days before: 1 to 60")).toBeVisible();
  await dialog.getByLabel("Days before it ends").fill("3");
  await dialog.getByRole("button", { name: "Save workflow" }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByRole("region", { name: "Last call" })).toContainText("3 days before a package ends");
  // Back to a lapse: its own message and days.
  await page.getByRole("button", { name: "Create workflow" }).click();
  await dialog.getByRole("radio", { name: "A package is running out" }).click();
  await dialog.getByRole("radio", { name: "A client hasn't been in for a while" }).click();
  await expect(dialog.getByLabel("Message")).toHaveValue("reactivation");
  await expect(dialog.getByLabel("Days since the last visit")).toHaveValue("60");
});
