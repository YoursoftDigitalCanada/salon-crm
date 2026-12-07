// Phase 8 staff commissions (PLAN.md §2G "Staff commissions (per service/product %, or fixed) + commission report",
// §7 "Reports (all / own commission)"; acceptance #6 "commission updated"): the owner gives a service a fixed
// commission (a bad amount is caught), sales are rung up, and Reports → Commissions shows each stylist's month: sales
// before tax, earned, paid out and owed, with the lines behind it; marking paid settles it. A stylist sees only theirs.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const send = async (method: "post" | "patch", url: string, data: unknown) => {
    const r = await page.request[method](`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await send("post", "/tax-rates/presets", { province: "ON" });
  const cut = await send("post", "/services", { name: "Cut", durationMin: 30, price: "50" });
  const colour = await send("post", "/services", { name: "Colour", durationMin: 60, price: "120" });
  const asha = await send("post", "/staff", { name: "Asha" });
  const bela = await send("post", "/staff", { name: "Bela" });
  await send("patch", `/staff/${asha.id}`, { commissionServicePct: "40" });
  await send("patch", `/staff/${bela.id}`, { commissionServicePct: "30" });
  return { ...o, headers, send, cut, colour, asha, bela };
}

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

/** A stylist joins by invitation and signs in, in their own browser page. */
async function stylistJoins(page: Page, browser: Browser, ownerToken: string) {
  const email = uniqueEmail("stylist");
  expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${ownerToken}`, origin: WEB }, data: { email, role: "staff" } })).status()).toBe(201);
  const link = await mailLink(page, email, "invitation");
  const p = await browser.newPage();
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await p.getByLabel("Your name").fill("Asha");
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  return { page: p, email };
}

test.describe("commissions", () => {
  test("a service's fixed commission, the month's report with its lines, and marking a stylist paid", async ({ page }) => {
    const s = await salon(page);

    // Settings → Services: colour pays a fixed 15; a bad amount is caught first.
    await page.goto(`${WEB}/settings/services`);
    await page.getByRole("button", { name: "Edit Colour" }).click();
    const form = page.getByRole("form", { name: "Edit Colour" });
    await form.getByLabel("Fixed commission").fill("1O");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Up to 2 decimals")).toBeVisible();
    await form.getByLabel("Fixed commission").fill("15");
    await form.getByRole("button", { name: "Save changes" }).click();
    await expect(form).toHaveCount(0);

    // Asha cuts (40 % of 45 after 10 % off = 18), Bela colours (fixed 15, not 30 % of 120); a tip earns nothing.
    await s.send("post", "/sales", {
      items: [
        { type: "service", refId: s.cut.id, staffId: s.asha.id, discount: { type: "percent", value: 10 } },
        { type: "service", refId: s.colour.id, staffId: s.bela.id },
      ],
      tip: "10",
      payments: [{ method: "cash", amount: "200" }],
    });

    await page.goto(`${WEB}/analytics`);
    await page.getByRole("button", { name: "Commissions" }).click();
    await expect(page).toHaveURL(`${WEB}/analytics/commissions`);
    const rows = page.getByTestId("commission-row");
    await expect(rows).toHaveCount(2);
    const asha = rows.filter({ hasText: "Asha" });
    await expect(asha.getByTestId("earned")).toHaveText(/18\.00/);
    await expect(asha).toContainText(/45\.00/);
    await expect(asha).toContainText("40 % services");
    const bela = rows.filter({ hasText: "Bela" });
    await expect(bela.getByTestId("earned")).toHaveText(/15\.00/);
    await expect(page.getByTestId("commission-totals")).toContainText(/33\.00/);

    // The lines behind Bela's: the colour, fixed.
    await bela.getByRole("button", { name: /Bela/ }).click();
    const detail = page.getByRole("dialog", { name: "Bela" });
    await expect(detail.getByTestId("commission-line")).toHaveCount(1);
    await expect(detail.getByTestId("commission-line")).toContainText("Colour");
    await expect(detail.getByTestId("commission-line")).toContainText("Fixed");
    await detail.getByRole("button", { name: "Close" }).first().click();

    // Pay Asha.
    await asha.getByRole("button", { name: "Mark paid" }).click();
    const confirm = page.getByRole("dialog", { name: /Mark .*18\.00 paid to Asha/ });
    await confirm.getByRole("button", { name: "Mark paid" }).click();
    await expect(page.getByText(/18\.00 marked paid to Asha/)).toBeVisible();
    await expect(asha.getByTestId("owed")).toHaveText(/0\.00/);
    await expect(asha).toContainText("Paid");
    await expect(bela.getByRole("button", { name: "Mark paid" })).toBeVisible();

    // Last month: nothing earned; next month can't be picked from this one.
    await page.getByRole("button", { name: "Previous month" }).click();
    await expect(asha.getByTestId("earned")).toHaveText(/0\.00/);
    await page.getByRole("button", { name: "Next month" }).click();
    await expect(asha.getByTestId("earned")).toHaveText(/18\.00/);
    await expect(page.getByRole("button", { name: "Next month" })).toBeDisabled();
  });

  test("a refund at the till takes the commission back on the report, live", async ({ page }) => {
    const s = await salon(page);
    const sale = await s.send("post", "/sales", { items: [{ type: "service", refId: s.cut.id, staffId: s.asha.id }], payments: [{ method: "card", amount: "56.50" }] });
    await page.goto(`${WEB}/analytics/commissions`);
    const asha = page.getByTestId("commission-row").filter({ hasText: "Asha" });
    await expect(asha.getByTestId("earned")).toHaveText(/20\.00/);
    await s.send("post", `/sales/${sale.id}/refund`, { reason: "Unhappy" });
    await expect(asha.getByTestId("earned")).toHaveText(/0\.00/);
    await asha.getByRole("button", { name: /Asha/ }).click();
    await expect(page.getByRole("dialog", { name: "Asha" }).getByTestId("commission-line").filter({ hasText: "Refund" })).toContainText(/-.*20\.00/);
  });

  test("a stylist sees only their own month, and can't mark anything paid", async ({ page, browser }) => {
    const s = await salon(page);
    await s.send("post", "/sales", {
      items: [
        { type: "service", refId: s.cut.id, staffId: s.asha.id },
        { type: "service", refId: s.colour.id, staffId: s.bela.id },
      ],
      payments: [{ method: "cash", amount: "200" }],
    });
    const stylist = await stylistJoins(page, browser, s.token);
    await stylist.page.goto(`${WEB}/analytics/commissions`);
    await expect(stylist.page.getByText("Your login isn't linked to a stylist profile yet", { exact: false })).toBeVisible();

    await sql("UPDATE staff SET user_id = (SELECT id FROM users WHERE email = $1) WHERE id = $2", [stylist.email, s.asha.id]);
    await stylist.page.reload();
    const rows = stylist.page.getByTestId("commission-row");
    await expect(rows).toHaveCount(1);
    await expect(rows).toContainText("Asha");
    await expect(rows.getByTestId("earned")).toHaveText(/20\.00/);
    await expect(stylist.page.getByRole("button", { name: "Mark paid" })).toHaveCount(0);
    await expect(stylist.page.getByText("What you earned this month")).toBeVisible();
    await stylist.page.close();
  });
});
