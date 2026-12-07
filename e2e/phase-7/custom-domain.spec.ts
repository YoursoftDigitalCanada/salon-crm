// A salon's own domain (PLAN.md §0 "Booking URL", §4 "Custom domains", Phase 7): the owner adds it in Settings → Online
// booking, copies the two DNS records, checks (nothing yet, then a wrong value, then the right one: DNS_MODE=fake, the
// records are "added at the provider" through POST /dev/dns), and the booking page then answers on that domain. The
// domain itself is played by page.route, which passes its requests on to the local booking site.
import { expect, type Page, test } from "@playwright/test";
import { API, PASSWORD, uniqueEmail, WEB } from "../support/session";
import { BOOK, salon } from "./fixtures";

test.use({ locale: "en-GB", permissions: ["local-network-access"] });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

const dns = async (page: Page, type: string, name: string, value: string) => {
  const r = await page.request.post(`${API}/dev/dns`, { data: { type, name, value } });
  expect(r.status()).toBe(204);
};

/** The link in the last captured mail of this kind (as in the phase-4 settings tests). */
async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

/** `domain` serves the booking site, as it will once its CNAME points at us (over HTTPS, as Caddy serves it: Chrome
 * won't let a plain-http public page call the API on localhost). */
async function serve(page: Page, domain: string) {
  await page.route(`https://${domain}/**`, async (r) => {
    const u = new URL(r.request().url());
    await r.fulfill({ response: await r.fetch({ url: `${BOOK}${u.pathname}${u.search}` }) });
  });
}

test.describe("Online booking: the salon's own domain", () => {
  test("add the domain, copy the records, check DNS until it's verified; the booking page then opens there", async ({ page }) => {
    await salon(page, "Domain Salon");
    const domain = `book.domain-${Date.now().toString(36)}.test`;
    await page.goto(`${WEB}/settings/online`);
    await expect(page.getByTestId("no-domain")).toBeVisible();
    // Locally the booking site doesn't read salons from host names, so no subdomain is offered.
    await expect(page.getByTestId("subdomain")).toHaveCount(0);

    // A wrong entry is a field error, from the form itself and from the API (one of our own hosts).
    const field = page.getByRole("textbox", { name: "Add your domain" });
    await field.fill("not a domain");
    await page.getByRole("button", { name: "Save domain" }).click();
    await expect(page.getByText("Enter a domain like book.yoursalon.com")).toBeVisible();
    await field.fill(`https://${domain.toUpperCase()}/`);
    await page.getByRole("button", { name: "Save domain" }).click();

    const shown = page.getByTestId("custom-domain");
    await expect(shown).toContainText(domain);
    await expect(shown).toContainText("Waiting for DNS");
    await expect(page.getByTestId("record-CNAME")).toContainText("localhost");
    const txt = page.getByTestId("record-TXT");
    await expect(txt).toContainText(`_salon-verify.${domain}`);
    const value = (await txt.locator("code").nth(1).textContent())!;
    expect(value).toMatch(/^salon-verify=[A-Za-z0-9_-]{32}$/);

    const check = page.getByRole("button", { name: "Check DNS now" });
    await check.click();
    await expect(page.getByText("We couldn't find the TXT record yet")).toBeVisible();
    await dns(page, "TXT", `_salon-verify.${domain}`, "salon-verify=not-this-one");
    await check.click();
    await expect(page.getByText("The TXT record is there but has a different value")).toBeVisible();

    // Before it's verified the booking page doesn't answer there.
    const before = await page.request.get(`${API}/public/${domain}`);
    expect(before.status()).toBe(404);

    await dns(page, "TXT", `_salon-verify.${domain}`, value);
    await check.click();
    await expect(shown).toContainText("Verified");
    await expect(page.getByText("Verified. Now add the other record")).toBeVisible();
    await dns(page, "CNAME", domain, "localhost");
    await page.getByRole("button", { name: "Check again" }).click();
    await expect(page.getByText("Verified, and the domain already points here")).toBeVisible();
    await expect(shown.getByRole("link", { name: "Open" })).toHaveAttribute("href", `https://${domain}`);

    // The salon's page on its own domain.
    await serve(page, domain);
    await page.goto(`https://${domain}/`);
    await expect(page.getByTestId("about-team")).toContainText("Asha");
    await expect(page).toHaveURL(`https://${domain}/`);

    // Removing it: confirmed, and the booking page stops answering there.
    await page.goto(`${WEB}/settings/online`);
    await page.getByRole("button", { name: "Remove domain" }).click();
    await page.getByRole("dialog").getByRole("button", { name: "Remove domain" }).click();
    await expect(page.getByTestId("no-domain")).toBeVisible();
    expect((await page.request.get(`${API}/public/${domain}`)).status()).toBe(404);
  });

  test("a manager sees the domain and its records but can't change it", async ({ page, browser }) => {
    const s = await salon(page, "Domain Read Salon");
    const domain = `book.read-${Date.now().toString(36)}.test`;
    const put = await page.request.put(`${API}/domain`, { headers: { authorization: `Bearer ${s.token}`, origin: WEB }, data: { domain } });
    expect(put.status()).toBe(200);
    // A manager joins through an invite (as in the phase-4 settings tests).
    const email = uniqueEmail("manager");
    const auth = { authorization: `Bearer ${s.token}`, origin: WEB };
    expect((await page.request.post(`${API}/invitations`, { headers: auth, data: { email, role: "manager" } })).status()).toBe(201);
    const link = await mailLink(page, email, "invitation");
    const mgr = await browser.newPage({ locale: "en-GB" });
    await mgr.emulateMedia({ reducedMotion: "reduce" });
    await mgr.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
    await mgr.getByLabel("Your name").fill("Mira Manager");
    await mgr.getByLabel("Password", { exact: true }).fill(PASSWORD);
    await mgr.getByRole("button", { name: "Accept and join" }).click();
    await expect(mgr.locator('main[data-view="dashboard"]')).toBeVisible();
    await mgr.goto(`${WEB}/settings/online`);
    await expect(mgr.getByTestId("custom-domain")).toContainText(domain);
    await expect(mgr.getByTestId("record-TXT")).toBeVisible();
    await expect(mgr.getByText("Only the salon owner can add or change the domain.")).toBeVisible();
    await expect(mgr.getByRole("button", { name: "Check DNS now" })).toHaveCount(0);
    await expect(mgr.getByRole("textbox", { name: "Add your domain" })).toHaveCount(0);
    await mgr.close();
  });
});
