// Phase 8 receipts (PLAN.md §2G "Receipts: print (80 mm thermal), PDF, email, WhatsApp"; acceptance #6 "receipt
// printed and sent"): the owner fills in Settings → Receipts (tidied tax numbers, a wrong one refused, the invoice
// prefix), then a sale's receipt is printed, saved as a PDF, emailed with the PDF attached, texted as a link that opens
// without signing in, and handed to WhatsApp on this device. A walk-in sale asks where to send it.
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
  return { ...o, headers, post, cut };
}

test.describe("receipts", () => {
  test("Settings → Receipts: tax numbers tidied, a wrong one refused, the prefix numbers the next sale", async ({ page }) => {
    const s = await salon(page);
    await page.goto(`${WEB}/settings/receipts`);
    const form = page.getByRole("form", { name: "Receipts" });
    await expect(form.getByLabel("GSTIN")).toHaveCount(0);
    await form.getByLabel("Legal business name").fill("Glow Studio Inc.");
    await form.getByLabel("GST/HST number").fill("123456789rt0001");
    await form.getByLabel("QST number").fill("12345");
    await form.getByLabel("Invoice number prefix").fill("GS-");
    await form.getByLabel("Footer").fill("Exchanges within 14 days");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(form.getByText("Like 1234567890 TQ0001")).toBeVisible();
    await form.getByLabel("QST number").fill("");
    await page.getByRole("button", { name: "Save changes" }).click();
    await expect(page.getByText("Saved")).toBeVisible();
    await page.reload();
    await expect(form.getByLabel("GST/HST number")).toHaveValue("123456789 RT0001");
    await expect(form.getByLabel("Invoice number prefix")).toHaveValue("GS-");

    const sale = await s.post("/sales", { items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "cash", amount: "56.50" }] });
    expect(sale.invoiceNo).toBe("GS-000001");
  });

  test("print, save, email, text and WhatsApp from sales history; the texted link opens without signing in", async ({ page }) => {
    const s = await salon(page);
    const email = `mira.${Date.now()}@e2e.test`;
    const client = await s.post("/clients", { firstName: "Mira", lastName: "Shah", phone: `+1416555${String(Date.now() % 10_000).padStart(4, "0")}`, email });
    const sale = await s.post("/sales", { clientId: client.id, items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "card", amount: "56.50" }] });

    await page.goto(`${WEB}/pos/history`);
    await page.getByRole("list", { name: "Sales" }).getByTestId("sale-row").first().click();
    const receipt = page.getByRole("dialog").getByRole("group", { name: "Receipt" });

    // Save: the PDF, named after the invoice.
    const [file] = await Promise.all([page.waitForEvent("download"), receipt.getByRole("button", { name: "PDF" }).click()]);
    expect(file.suggestedFilename()).toBe(`${sale.invoiceNo}.pdf`);
    // Print: the till asks the API for the same PDF.
    const [printed] = await Promise.all([page.waitForResponse((r) => r.url().endsWith(`/sales/${sale.id}/receipt.pdf`)), receipt.getByRole("button", { name: "Print" }).click()]);
    expect([printed.status(), printed.headers()["content-type"]]).toEqual([200, "application/pdf"]);

    // Email: to the client's own address, PDF attached.
    await receipt.getByRole("button", { name: "Email" }).click();
    const byEmail = receipt.getByRole("form", { name: "Send the receipt by email" });
    await expect(byEmail.getByText("Leave empty to use Mira Shah's email")).toBeVisible();
    await byEmail.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(`Receipt sent to ${email}`)).toBeVisible();
    const mail = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(email)}&kind=receipt`)).json()).data[0];
    expect(mail.attachments).toEqual([{ filename: `${sale.invoiceNo}.pdf`, size: expect.any(Number) }]);

    // Text: the client's number is filled in; the message carries a link that opens the PDF signed out.
    await receipt.getByRole("button", { name: "Text" }).click();
    const byText = receipt.getByRole("form", { name: "Send the receipt by text message" });
    await expect(byText.getByLabel("Mobile number")).toHaveValue(client.phone);
    await byText.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(`Receipt sent to ${client.phone}`)).toBeVisible();
    const sms = (await (await page.request.get(`${API}/dev/sms?to=${encodeURIComponent(client.phone)}`)).json()).data[0];
    const link = /(https?:\/\/\S+)/.exec(sms.text)![1]!;
    const signedOut = await page.request.get(link);
    expect([signedOut.status(), signedOut.headers()["content-type"]]).toEqual([200, "application/pdf"]);
    expect((await page.request.get(link.replace(/key=.{4}/, "key=xxxx"))).status()).toBe(404);

    // WhatsApp: opens on this device with the message written.
    await page.evaluate(() => {
      (window as unknown as { opened: string[] }).opened = [];
      window.open = ((url: string) => {
        (window as unknown as { opened: string[] }).opened.push(String(url));
        return null;
      }) as typeof window.open;
    });
    await receipt.getByRole("button", { name: "WhatsApp" }).click();
    await receipt.getByRole("form", { name: "Send the receipt on WhatsApp" }).getByRole("button", { name: "Open WhatsApp" }).click();
    await expect(page.getByText(`WhatsApp opened with the receipt for ${client.phone}`)).toBeVisible();
    const opened = await page.evaluate(() => (window as unknown as { opened: string[] }).opened);
    expect(opened).toHaveLength(1);
    const wa = new URL(opened[0]!);
    expect(`${wa.origin}${wa.pathname}`).toBe(`https://wa.me/${client.phone.slice(1)}`);
    expect(wa.searchParams.get("text")).toContain(`Your receipt ${sale.invoiceNo}`);
  });

  test("a walk-in sale asks where to send it; a wrong address is caught before sending", async ({ page }) => {
    const s = await salon(page);
    await s.post("/sales", { items: [{ type: "service", refId: s.cut.id }], payments: [{ method: "cash", amount: "56.50" }] });
    await page.goto(`${WEB}/pos/history`);
    await page.getByRole("list", { name: "Sales" }).getByTestId("sale-row").first().click();
    const receipt = page.getByRole("dialog").getByRole("group", { name: "Receipt" });
    await receipt.getByRole("button", { name: "Email" }).click();
    const form = receipt.getByRole("form", { name: "Send the receipt by email" });
    await expect(form.getByText("No client on this sale: enter where to send it")).toBeVisible();
    await form.getByRole("button", { name: "Send" }).click();
    await expect(form.getByText("The client has no email address: enter one")).toBeVisible();
    await form.getByLabel("Email address").fill("not-an-email");
    await form.getByRole("button", { name: "Send" }).click();
    await expect(form.getByText("Enter a valid email address")).toBeVisible();
    const to = `walkin.${Date.now()}@e2e.test`;
    await form.getByLabel("Email address").fill(to);
    await form.getByRole("button", { name: "Send" }).click();
    await expect(page.getByText(`Receipt sent to ${to}`)).toBeVisible();
    await expect(receipt.getByRole("form")).toHaveCount(0);
  });

  test("right after a sale at the till, the receipt can be saved", async ({ page }) => {
    await salon(page);
    await page.goto(`${WEB}/pos`);
    await page.getByRole("list", { name: "Services" }).getByRole("button", { name: /Cut/ }).click();
    await page.getByRole("button", { name: /^Charge/ }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Complete the sale" }).click();
    const done = page.getByRole("dialog");
    await expect(done.getByText("Sale complete")).toBeVisible();
    const [file] = await Promise.all([page.waitForEvent("download"), done.getByRole("group", { name: "Receipt" }).getByRole("button", { name: "PDF" }).click()]);
    expect(file.suggestedFilename()).toBe("INV-000001.pdf");
  });
});
