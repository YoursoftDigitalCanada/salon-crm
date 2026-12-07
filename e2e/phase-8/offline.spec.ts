// Phase 8 offline till (PLAN.md §2G "Offline POS", acceptance #7): the till saves its price book while online; when the
// connection drops it says so, sells services and products from the saved menu (walk-ins only, paid in full, by cash,
// card or bank), works the money out itself and queues each sale. Three sales rung up offline reach the server once
// each when the connection is back, numbered then. One the server refuses (its service was deleted meanwhile) stays
// on the till with why, to try again or discard.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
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
  const colour = await post("/services", { name: "Colour", durationMin: 60, price: "120" });
  const barcode = `7${Date.now()}`.slice(0, 13);
  await sql("INSERT INTO products (tenant_id, name, barcode, sell_price) VALUES ($1, 'Argan oil', $2, 35)", [o.tenantId, barcode]);
  return { ...o, headers, cut, colour, barcode };
}

/** Open the till online and wait until its price book is saved on the device. */
async function openTill(page: Page) {
  const book = page.waitForResponse((r) => r.url().endsWith("/sales/price-book") && r.ok());
  await page.goto(`${WEB}/pos`);
  await book;
  await expect
    .poll(() =>
      page.evaluate(
        () =>
          new Promise<number>((resolve) => {
            const open = indexedDB.open("salon-offline");
            open.onsuccess = () => {
              const db = open.result;
              if (!db.objectStoreNames.contains("price_books")) return resolve(0), db.close();
              const n = db.transaction("price_books").objectStore("price_books").count();
              n.onsuccess = () => (resolve(n.result), db.close());
            };
            open.onerror = () => resolve(0);
          }),
      ),
    )
    .toBe(1);
}

const services = (page: Page) => page.getByRole("list", { name: "Services" });

/** Charge what's in the cart offline: the total on the button, paid in full one way. */
async function saveOffline(page: Page, total: RegExp, method: "Cash" | "Card" | "Bank transfer", cash?: string) {
  await page.getByRole("button", { name: total }).click();
  const pay = page.getByRole("dialog");
  await expect(pay.getByLabel("Way of paying 1").locator("option")).toHaveText(["Cash", "Card", "Bank transfer"]);
  await pay.getByLabel("Way of paying 1").selectOption({ label: method });
  if (cash) await pay.getByLabel("Amount 1").fill(cash);
  await pay.getByRole("button", { name: "Save offline" }).click();
  await expect(page.getByText("Saved offline").last()).toBeVisible();
  await expect(page.getByText("The cart is empty")).toBeVisible();
}

test.describe("offline till", () => {
  test("three sales rung up offline reach the server once each when the connection is back", async ({ page, context }) => {
    const s = await salon(page);
    await openTill(page);
    await context.setOffline(true);

    const banner = page.getByTestId("pos-offline");
    await expect(banner).toContainText("You're offline.");
    await expect(banner).toContainText("sells services and products from its saved menu");
    // No client, packages or memberships offline.
    await expect(page.getByText(/walk-in sales of services and products only/)).toBeVisible();
    await expect(page.getByPlaceholder("Find a client (name or phone)")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Packages" })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Sell a gift card" })).toHaveCount(0);

    // 1: a cut by card, 56.50 with HST, worked out on the device.
    await services(page).getByRole("button", { name: /Cut/ }).click();
    await expect(page.getByTestId("total")).toHaveText(/56\.50/);
    await saveOffline(page, /Charge .*56\.50/, "Card");
    await expect(page.getByTestId("pos-offline-waiting")).toContainText("1 sale (CA$56.50) waiting to sync");

    // 2: two colours and a bottle scanned by its barcode, a 5 tip, cash 350: 2 × 120 + 35 = 275; HST 35.75; 315.75.
    await services(page).getByRole("button", { name: /Colour/ }).click();
    await services(page).getByRole("button", { name: /Colour/ }).click();
    await page.getByRole("tab", { name: "Products", exact: true }).click();
    const search = page.getByPlaceholder("Search products or scan a barcode");
    await search.fill(s.barcode);
    await search.press("Enter");
    await expect(page.getByRole("listitem", { name: "Argan oil" })).toBeVisible();
    await page.getByLabel("Tip").fill("5");
    await expect(page.getByTestId("total")).toHaveText(/315\.75/);
    // Offline a sale is paid in full: less than due can't be saved.
    await page.getByRole("button", { name: /Charge .*315\.75/ }).click();
    const pay = page.getByRole("dialog");
    await pay.getByLabel("Amount 1").fill("300");
    await expect(pay.getByText("Offline a sale is paid in full.")).toBeVisible();
    await expect(pay.getByRole("button", { name: "Save offline" })).toBeDisabled();
    await pay.getByRole("button", { name: "Cancel" }).click();
    await saveOffline(page, /Charge .*315\.75/, "Cash", "350");

    // 3: a cut with 10 % off the whole cart, by bank transfer: 45 + HST = 50.85.
    await page.getByRole("tab", { name: "Services", exact: true }).click();
    await services(page).getByRole("button", { name: /Cut/ }).click();
    await page.getByLabel("Discount value (Discount on the whole cart)").fill("10");
    await expect(page.getByTestId("total")).toHaveText(/50\.85/);
    await saveOffline(page, /Charge .*50\.85/, "Bank transfer");
    await expect(page.getByTestId("pos-offline-waiting")).toContainText("3 sales (CA$423.10) waiting to sync");
    await expect(page.getByTestId("pos-offline-waiting")).toContainText("They sync when the internet is back.");

    // Back online: they sync by themselves, numbered now, once each.
    await context.setOffline(false);
    await expect(page.getByText("3 offline sales synced")).toBeVisible();
    await expect(page.getByTestId("pos-offline")).toHaveCount(0);
    const list = await page.request.get(`${API}/sales?limit=10`, { headers: s.headers });
    const sales = ((await list.json()).data as { invoiceNo: string; total: string; status: string; payments: { method: string; amount: string }[] }[]).reverse();
    expect(sales.map((x) => [x.invoiceNo, x.total, x.status, x.payments.map((p) => `${p.method} ${p.amount}`).join(", ")])).toEqual([
      ["INV-000001", "56.50", "paid", "card 56.50"],
      ["INV-000002", "315.75", "paid", "cash 315.75"],
      ["INV-000003", "50.85", "paid", "bank 50.85"],
    ]);

    // A reload finds nothing left to send: still three sales.
    await page.reload();
    await expect(services(page).getByRole("button", { name: /Cut/ })).toBeVisible();
    await expect(page.getByTestId("pos-offline")).toHaveCount(0);
    expect((await (await page.request.get(`${API}/sales?limit=10`, { headers: s.headers })).json()).data).toHaveLength(3);
  });

  test("one the server refuses stays on the till with why, to discard", async ({ page, context }) => {
    const s = await salon(page);
    await openTill(page);
    await context.setOffline(true);
    await services(page).getByRole("button", { name: /Colour/ }).click();
    await saveOffline(page, /Charge .*135\.60/, "Card");
    // Meanwhile the colour is taken off the menu.
    await sql("UPDATE services SET deleted_at = now() WHERE id = $1", [s.colour.id]);

    await context.setOffline(false);
    const failed = page.getByTestId("pos-offline-failed");
    await expect(failed).toContainText("Colour");
    await expect(failed).toContainText("CA$135.60");
    await expect(failed).toContainText("Service not found");
    await expect(page.getByText("1 offline sale couldn't be rung up")).toBeVisible();
    // Trying again sends it again (by itself, being online) and gets the same answer.
    const again = page.waitForResponse((r) => r.url().endsWith("/sales/sync"));
    await failed.getByRole("button", { name: "Try again" }).click();
    await again;
    await expect(failed).toContainText("Service not found");

    await failed.getByRole("button", { name: "Discard" }).click();
    const confirm = page.getByRole("dialog");
    await expect(confirm).toContainText("Discard the offline sale of CA$135.60?");
    await confirm.getByRole("button", { name: "Discard" }).click();
    await expect(page.getByTestId("pos-offline")).toHaveCount(0);
    expect((await (await page.request.get(`${API}/sales`, { headers: s.headers })).json()).data).toHaveLength(0);
  });
});
