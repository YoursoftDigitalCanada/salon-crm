// Phase 11 "Pay balance" (PLAN.md §2I "Deposits/payments in chat", review log #61): a sale that was only part paid at
// the till is opened in sales history, and the receptionist sends the client a link for what's left by email. The
// client pays it on the salon's own Stripe checkout (PAYMENTS_MODE=fake plays Stripe: /dev/pay/:id/pay pays and fires
// the signed webhook), and the open sale turns paid without anyone touching the till.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, WEB } from "../support/session";
import { call, phone, salon } from "../phase-7/fixtures";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("a part-paid sale: send a pay link by email, the client pays it, the sale is paid", async ({ page, request }) => {
  const s = await salon(page, "Pay Link Salon");
  const u = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  await call(page, s.token, "/payments/connection", { provider: "stripe", secretKey: `sk_test_${u}e2eabcdef`, webhookSecret: `whsec_${u}e2eabcdef` }, "put");
  const email = `paylink.${u}@example.com`;
  const client = await call(page, s.token, "/clients", { firstName: "Nina", lastName: "Rao", phone: `+91${phone()}`, email });
  const sale = await call<{ id: string; status: string }>(page, s.token, "/sales", { clientId: client.id, items: [{ type: "service", refId: s.cut }], payments: [{ method: "cash", amount: "200" }] });
  expect(sale.status).toBe("partially_paid");

  await page.goto(`${WEB}/pos/history`);
  await page.getByRole("list", { name: "Sales" }).getByTestId("sale-row").first().click();
  const dialog = page.getByRole("dialog");
  await expect(dialog.getByTestId("sale-detail")).toContainText("Part paid");
  const panel = dialog.getByTestId("pay-link");
  await expect(panel).toContainText(/A link to pay the .*300\.00 still owed online/);
  await panel.getByRole("button", { name: "Send by email" }).click();
  await expect(page.getByText(`Pay link sent to ${email}`)).toBeVisible();
  const url = await panel.getByTestId("pay-link-url").textContent();
  expect(url).toMatch(/\/dev\/pay\/cs_fake_/);
  await expect(panel).toContainText(/Open for .*300\.00/);

  // The email carries the link.
  await expect.poll(async () => JSON.stringify((await (await request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}`)).json()).data)).toContain(new URL(url!).pathname);

  // The client pays on Stripe's page; the sale turns paid while it's open here.
  expect((await request.get(`${url}/pay`, { maxRedirects: 0 })).status()).toBe(303);
  await expect(dialog.getByTestId("sale-detail")).not.toContainText("Part paid", { timeout: 15_000 });
  await expect(dialog.getByTestId("sale-detail")).toContainText("Paid");
  await expect(dialog.getByTestId("pay-link")).toHaveCount(0);
  const [p] = await sql<{ provider: string }>("SELECT provider FROM payments WHERE sale_id = $1 AND method = 'online'", [sale.id]);
  expect(p!.provider).toBe("stripe");
});
