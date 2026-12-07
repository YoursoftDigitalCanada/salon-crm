// Phase 8 checkout from the calendar and sales history (PLAN.md §2G "POS & checkout", "sales history with search by
// client/item/date", "Refunds (full/partial), void"; acceptance #6): the receptionist opens a booking in the calendar,
// checks it out with the booked service and stylist filled in, and the visit is marked done. In sales history an open
// sale is paid off, one line of a sale is refunded, and a mistaken sale is voided; searching finds sales by client.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { at, book, openDay, post, setup } from "../phase-6/fixtures";
import { API, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const sell = (page: Page, token: string, data: unknown) =>
  post<{ id: string; invoiceNo: string | null; items: { id: string }[] }>(
    page,
    token,
    "/sales",
    data,
  );

test.describe("checkout from the calendar", () => {
  test("the booking's service, stylist and client are filled in; paying completes the visit; it can't be checked out twice", async ({
    page,
  }) => {
    const s = await setup(page);
    const client = await post(page, s.token, "/clients", {
      firstName: "Mira",
      lastName: "Shah",
      phone: "+919812300001",
    });
    const appt = await post<{ id: string; refCode: string }>(page, s.token, "/appointments", {
      serviceIds: [s.cut],
      staffId: s.staff.bela,
      startsAt: at("11:00"),
      clientId: client.id,
    });

    await openDay(page);
    await page.getByRole("button", { name: /Mira Shah, 11:00–11:30 · Cut, Confirmed/ }).click();
    const detail = page.getByRole("dialog", { name: "Mira Shah" });
    await detail.getByRole("button", { name: "Check out" }).click();

    await expect(page).toHaveURL(`${WEB}/pos/${appt.id}`);
    await expect(page.getByTestId("pos-booking")).toContainText(
      `Checking out booking ${appt.refCode} · Mira Shah`,
    );
    await expect(page.getByTestId("pos-client")).toContainText("Mira Shah");
    const line = page.getByRole("listitem", { name: "Cut" });
    await expect(line.getByLabel("Stylist for Cut")).toHaveValue(s.staff.bela);
    // India: GST inside the menu price.
    await expect(page.getByTestId("total")).toHaveText(/500\.00/);

    await page.getByRole("button", { name: /^Charge/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Complete the sale" }).click();
    const done = page.getByRole("dialog");
    await expect(done.getByText("Sale complete")).toBeVisible();
    await expect(done.getByText("Visit marked as done")).toBeVisible();
    await done.getByRole("button", { name: "Next sale" }).click();
    await expect(page).toHaveURL(`${WEB}/pos`);

    const a = await (
      await page.request.get(`${API}/appointments/${appt.id}`, {
        headers: { authorization: `Bearer ${s.token}`, origin: WEB },
      })
    ).json();
    expect(a.status).toBe("completed");

    // Opening the same checkout again: the API says it's done already, and Charge stays off.
    await page.goto(`${WEB}/pos/${appt.id}`);
    await expect(page.getByRole("alert")).toContainText("already has a sale");
    await expect(page.getByRole("button", { name: /^Charge/ })).toBeDisabled();
    await page.getByRole("button", { name: "Not this booking" }).click();
    await expect(page).toHaveURL(`${WEB}/pos`);
  });

  test("a cancelled booking opened in checkout says it can't be checked out", async ({ page }) => {
    const s = await setup(page);
    const appt = await book(page, s, s.staff.asha, "12:00");
    await post(page, s.token, `/appointments/${appt.id}/cancel`, { reason: "Client called" });
    await page.goto(`${WEB}/pos/${appt.id}`);
    await expect(page.getByRole("alert")).toContainText(
      "This booking was cancelled, so it can't be checked out",
    );
  });
});

test.describe("sales history", () => {
  test("pay off an open sale, refund one line, void a mistake; search by client", async ({
    page,
  }) => {
    const s = await setup(page);
    const mira = await post(page, s.token, "/clients", {
      firstName: "Mira",
      lastName: "Shah",
      phone: "+919812300002",
    });
    const [wax] = await sql<{ id: string }>(
      "INSERT INTO products (tenant_id, name, sell_price) SELECT tenant_id, 'Wax', 200 FROM staff WHERE id = $1 RETURNING id",
      [s.staff.asha],
    );
    const open = await sell(page, s.token, {
      clientId: mira.id,
      items: [{ type: "service", refId: s.cut }],
      payments: [{ method: "cash", amount: "100" }],
    });
    const two = await sell(page, s.token, {
      items: [
        { type: "service", refId: s.cut },
        { type: "product", refId: wax!.id, qty: 2 },
      ],
      payments: [{ method: "card", amount: "900" }],
    });
    const oops = await sell(page, s.token, {
      items: [{ type: "service", refId: s.cut }],
      payments: [{ method: "cash", amount: "500" }],
    });

    await page.goto(`${WEB}/pos`);
    await page.getByRole("button", { name: "Sales history" }).click();
    await expect(page).toHaveURL(`${WEB}/pos/history`);
    const rows = page.getByRole("list", { name: "Sales" }).getByTestId("sale-row");
    await expect(rows).toHaveCount(3);
    await expect(rows.first()).toContainText(oops.invoiceNo!);
    await expect(rows.nth(2)).toContainText("Not paid yet");
    await expect(rows.nth(2)).toContainText("Part paid");

    // Search by client.
    await page.getByPlaceholder("Invoice number, client or item").fill("mira");
    await expect(rows).toHaveCount(1);
    await rows.first().click();
    let dialog = page.getByRole("dialog");
    await expect(dialog.getByTestId("sale-detail")).toContainText("Part paid");
    await dialog.getByRole("button", { name: /Take .*400\.00/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Complete the sale" }).click();
    await expect(page.getByRole("dialog").getByText(/Invoice INV-000003/)).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Done" }).click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(rows.first()).toContainText("Paid");
    await page.getByRole("button", { name: "Clear filters" }).click();

    // Refund one bottle of wax, back on the card.
    await rows.filter({ hasText: two.invoiceNo! }).click();
    dialog = page.getByRole("dialog");
    await dialog.getByRole("button", { name: "Refund" }).click();
    const form = page.getByRole("form", { name: `Refund ${two.invoiceNo}` });
    await form.getByLabel("Some of the lines").check();
    await form.getByLabel("How many Wax to refund").fill("1");
    await form.getByLabel("Put the products back on the shelf").check();
    await expect(page.getByRole("button", { name: "Give the money back" })).toBeDisabled();
    await form.getByLabel("Reason").fill("Wrong shade");
    await page.getByRole("button", { name: "Give the money back" }).click();
    await expect(page.getByText(/200\.00 given back/).first()).toBeVisible();
    await rows.filter({ hasText: two.invoiceNo! }).click();
    await expect(page.getByRole("dialog").getByTestId("sale-detail")).toContainText("1 refunded");
    await expect(page.getByRole("dialog").getByTestId("sale-detail")).toContainText("Wrong shade");
    await page.keyboard.press("Escape");

    // Void the mistake: its cash goes back.
    await rows.filter({ hasText: oops.invoiceNo! }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Void" }).click();
    await expect(page.getByRole("button", { name: "Void the sale" })).toBeDisabled();
    await page.getByLabel("Why").fill("Rang up twice");
    await page.getByRole("button", { name: "Void the sale" }).click();
    await expect(page.getByText("Sale voided")).toBeVisible();
    await expect(rows.filter({ hasText: oops.invoiceNo! })).toContainText("Void");

    const sale = await (
      await page.request.get(`${API}/sales/${oops.id}`, {
        headers: { authorization: `Bearer ${s.token}`, origin: WEB },
      })
    ).json();
    expect(sale).toMatchObject({ status: "void", refundedTotal: "500.00" });
    const refunded = await (
      await page.request.get(`${API}/sales/${two.id}`, {
        headers: { authorization: `Bearer ${s.token}`, origin: WEB },
      })
    ).json();
    expect(refunded.refunds).toEqual([
      expect.objectContaining({
        itemId: two.items[1]!.id,
        qty: 1,
        amount: "200.00",
        restock: true,
        reason: "Wrong shade",
      }),
    ]);
  });
});
