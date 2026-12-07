// Phase 8 memberships (PLAN.md §2G "memberships"): the owner makes a plan (a price a month or a year, a percent off
// services and off products); the front desk sells it at the till to a chosen client (never to a walk-in), and from
// the next sale the client's services and products show the member's percent off, with the plan named in the cart.
// The client's profile says until when they're a member and lists each period bought.
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function salon(page: Page) {
  const o = await registerOwner(page, { timezone: "America/Toronto" });
  const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
  const post = async (url: string, data: unknown) => {
    const r = await page.request.post(`${API}${url}`, { headers, data });
    expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
    return r.json();
  };
  await post("/tax-rates/presets", { province: "ON" });
  const cut = await post("/services", { name: "Cut", durationMin: 30, price: "50" });
  const client = await post("/clients", { firstName: "Mira", lastName: "Shah" });
  return { ...o, headers, cut, client };
}

async function pickMira(page: Page) {
  await page.getByPlaceholder("Find a client (name or phone)").fill("Mira");
  await page.getByRole("list", { name: "Clients found" }).getByRole("button", { name: /Mira Shah/ }).click();
  await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
}

test.describe("memberships", () => {
  test("a plan made, sold to a client, and their next cut at the member's price", async ({ page }) => {
    const s = await salon(page);

    // Making it: nothing off, too much off and an empty name are each refused.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Memberships", exact: true }).click();
    await expect(page).toHaveURL(/\/pos\/memberships$/);
    await page.getByRole("button", { name: "New plan" }).click();
    const form = page.getByRole("form", { name: "New plan" });
    await form.getByLabel("Price for one period").fill("49");
    await page.getByRole("button", { name: "Make plan" }).click();
    await expect(form.getByText("Required")).toBeVisible();
    await expect(form.getByText("Give members something off")).toBeVisible();
    await form.getByLabel("Name", { exact: true }).fill("Gold");
    await form.getByLabel("Off services (%)").fill("120");
    await page.getByRole("button", { name: "Make plan" }).click();
    await expect(form.getByText("A percent from 0 to 100")).toBeVisible();
    await form.getByLabel("Off services (%)").fill("10");
    await page.getByRole("button", { name: "Make plan" }).click();
    const row = page.getByTestId("plan-row");
    await expect(row).toHaveCount(1);
    await expect(row).toContainText("10 % off services");
    await expect(row).toContainText("CA$49.00 a month");
    await expect(row).toContainText("0 members now");

    // Selling it: not to a walk-in; one period, no quantity, discount or stylist.
    await page.getByRole("button", { name: "Back to checkout" }).click();
    await page.getByRole("tab", { name: "Memberships", exact: true }).click();
    await page.getByRole("list", { name: "Memberships" }).getByRole("button", { name: /Gold/ }).click();
    await page.getByRole("list", { name: "Memberships" }).getByRole("button", { name: /Gold/ }).click();
    const line = page.getByRole("listitem", { name: "Gold" });
    await expect(line).toHaveCount(1);
    await expect(page.getByText("Choose the client: the membership is theirs once paid.").first()).toBeVisible();
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await expect(line.getByRole("group", { name: /How many/ })).toHaveCount(0);
    await expect(line.getByRole("button", { name: "Discount" })).toHaveCount(0);
    await pickMira(page);
    // A cut in the same sale is full price: the membership starts once paid. 49 + 50, plus 13 % HST.
    await page.getByRole("tab", { name: "Services", exact: true }).click();
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    await expect(page.getByTestId("pos-member")).toHaveCount(0);
    await page.getByRole("button", { name: /Charge .*111\.87/ }).click();
    let pay = page.getByRole("dialog");
    await pay.getByLabel("Way of paying 1").selectOption("card");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // Next visit: the member's 10 % off the cut (45 + HST = 50.85), the plan named in the cart.
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    await pickMira(page);
    await expect(page.getByTestId("pos-member")).toContainText("Gold");
    await expect(page.getByTestId("pos-member")).toContainText("10 % off services");
    const cut = page.getByRole("listitem", { name: "Cut" });
    await expect(cut).toContainText("member −10 %");
    await expect(cut).toContainText("−CA$5.00");
    await page.getByRole("button", { name: /Charge .*50\.85/ }).click();
    pay = page.getByRole("dialog");
    await pay.getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText("Sale complete")).toBeVisible();

    // The profile: a member until a month from now; the period with its invoice.
    await page.goto(`${WEB}/contacts/${s.client.id}`);
    await page.getByRole("tablist", { name: "Profile sections" }).getByRole("tab", { name: "Memberships" }).click();
    await expect(page.getByTestId("member-now")).toContainText("Gold");
    await expect(page.getByTestId("member-now")).toContainText("member until");
    const periods = page.getByTestId("client-membership");
    await expect(periods).toHaveCount(1);
    await expect(periods).toContainText("Running");
    await expect(periods).toContainText("INV-000001");

    // What the API kept.
    const list = await (await page.request.get(`${API}/sales`, { headers: s.headers })).json();
    expect(list.data.map((x: { total: string; discountTotal: string }) => [x.total, x.discountTotal])).toEqual([
      ["50.85", "5.00"],
      ["111.87", "0.00"],
    ]);
  });
});
