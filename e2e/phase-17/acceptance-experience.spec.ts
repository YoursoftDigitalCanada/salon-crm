// PLAN.md §13 final acceptance, scenario 14: the dashboard and the booking site in every language they offer (the five
// of §0 plus Hindi for India), light and dark themes, an installable PWA (manifest + service worker in the production
// build) and the phone layout with the bottom dock. Production builds (vite preview), as the main config serves them.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

const BOOK = "http://localhost:4174";
const LOCALES = ["en", "fr", "es", "pt", "it", "hi"];
/** services.heading in apps/booking/src/i18n/locales/*.json. */
const BOOKING_HEADING: Record<string, string> = { en: "What would you like?", fr: "Que désirez-vous?", es: "¿Qué te gustaría?", pt: "O que você gostaria?", it: "Cosa desideri?", hi: "आप क्या करवाना चाहेंगे?" };
/** nav.dashboard in apps/web/src/i18n/locales/*.json. */
const NAV_DASHBOARD: Record<string, string> = { en: "Dashboard", fr: "Tableau de bord", es: "Panel", pt: "Painel", it: "Dashboard", hi: "डैशबोर्ड" };

test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test.describe("§13.14 languages, themes, PWA, mobile dock", () => {
  test("§13.14 every language on the dashboard's sign-in and the booking site; light and dark themes survive a reload", async ({ page }) => {
    // The dashboard: each language translates the page and sets <html lang>.
    await page.goto(`${WEB}/login`);
    const picker = page.locator("select").first();
    const offered = await picker.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    for (const l of LOCALES) expect(offered).toContain(l);
    const english = await page.getByRole("heading", { level: 1 }).textContent();
    for (const l of LOCALES.filter((x) => x !== "en")) {
      await page.locator("select").first().selectOption(l);
      await expect(page.locator("html")).toHaveAttribute("lang", l);
      await expect(page.getByRole("heading", { level: 1 })).not.toHaveText(english!);
    }
    await page.locator("select").first().selectOption("en");
    await expect(page.locator("html")).toHaveAttribute("lang", "en");

    // The booking site: the same languages.
    const { token } = await registerOwner(page, { businessName: "Languages Salon", timezone: "America/Toronto" });
    const slug = ((await (await page.request.get(`${API}/business`, { headers: { authorization: `Bearer ${token}`, origin: WEB } })).json()) as { slug: string }).slug;
    const svc = (await (await page.request.post(`${API}/services`, { headers: { authorization: `Bearer ${token}`, origin: WEB }, data: { name: "Cut", durationMin: 30, price: "50" } })).json()) as { id: string };
    const sty = (await (await page.request.post(`${API}/staff`, { headers: { authorization: `Bearer ${token}`, origin: WEB }, data: { name: "Asha" } })).json()) as { id: string };
    await page.request.put(`${API}/staff/${sty.id}/services`, { headers: { authorization: `Bearer ${token}`, origin: WEB }, data: { services: [{ serviceId: svc.id }] } });
    await page.goto(`${BOOK}/b/${slug}`);
    const bookPicker = page.locator("select").first();
    const bookOffered = await bookPicker.locator("option").evaluateAll((os) => os.map((o) => (o as HTMLOptionElement).value));
    for (const l of LOCALES) expect(bookOffered).toContain(l);
    for (const l of LOCALES) {
      await page.locator("select").first().selectOption(l);
      await expect(page.locator("html")).toHaveAttribute("lang", l);
      // The page's own words follow (apps/booking's locale files).
      await expect(page.getByRole("heading", { name: BOOKING_HEADING[l]!, exact: true })).toBeVisible();
    }

    // The dashboard's pages, signed in: the main menu and the calendar page in each language.
    for (const l of LOCALES) {
      await page.goto(`${WEB}/`);
      await page.evaluate((x) => localStorage.setItem("salon:lang", x), l);
      await page.goto(`${WEB}/calendar`);
      await expect(page.locator("html")).toHaveAttribute("lang", l);
      await expect(page.getByRole("navigation", { name: /./ }).first().locator('[data-id="dashboard"]')).toHaveAttribute("aria-label", NAV_DASHBOARD[l]!);
    }
    await page.evaluate(() => localStorage.setItem("salon:lang", "en"));

    // Themes: picked from the top bar, kept after a reload.
    await page.goto(`${WEB}/`);
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    // The body fades its background over 0.5 s when the theme changes, so wait until it shows the theme's own page
    // colour (read from --page on a probe element with no transition) instead of sampling it mid-fade.
    const bodyBg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
    const pageBg = () =>
      page.evaluate(() => {
        const d = document.createElement("div");
        d.style.transition = "none";
        d.style.background = "var(--page)";
        document.body.appendChild(d);
        const c = getComputedStyle(d).backgroundColor;
        d.remove();
        return c;
      });
    const settled = async () => (await bodyBg()) === (await pageBg());
    const lightBg = await pageBg();
    const themes = page.getByRole("tablist", { name: "Colour theme" });
    await themes.getByRole("tab", { name: "Dark" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect.poll(settled).toBe(true);
    const darkBg = await bodyBg();
    expect(darkBg).not.toBe(lightBg);
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await expect.poll(settled).toBe(true);
    expect(await bodyBg()).toBe(darkBg);
    await page.getByRole("tablist", { name: "Colour theme" }).getByRole("tab", { name: "Light" }).click();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "light");
    await expect.poll(settled).toBe(true);
    expect(await bodyBg()).toBe(lightBg);
  });

  test("§13.14 installable PWA: a standalone manifest and the app shell's service worker in charge", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/`);
    await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
    const href = await page.locator('link[rel="manifest"]').getAttribute("href");
    expect(href).toBeTruthy();
    const m = (await (await page.request.get(new URL(href!, WEB).toString())).json()) as { name: string; start_url: string; display: string; icons: { src: string }[] };
    expect(m.name).toBeTruthy();
    expect(m.display).toBe("standalone");
    expect(m.start_url).toMatch(/^\//);
    expect(m.icons.length).toBeGreaterThan(0);
    for (const i of m.icons) expect((await page.request.get(new URL(i.src, WEB).toString())).status()).toBe(200);
    const sw = await page.evaluate(async () => {
      const reg = await Promise.race([navigator.serviceWorker.ready, new Promise<null>((r) => setTimeout(() => r(null), 15_000))]);
      return reg ? { scope: reg.scope, script: reg.active?.scriptURL ?? null } : null;
    });
    expect(sw).toMatchObject({ scope: `${WEB}/`, script: `${WEB}/sw.js` });
  });

  test.describe("on a phone", () => {
    test.use({ viewport: { width: 412, height: 915 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2.625 });

    test("§13.14 on a phone the main menu is a dock at the bottom of the screen and moves between pages", async ({ page }) => {
      await registerOwner(page);
      await page.goto(`${WEB}/`);
      await expect(page.locator('main[data-view="dashboard"]')).toBeVisible();
      const dock = page.getByRole("navigation", { name: "Main" });
      await expect(dock).toBeVisible();
      await expect
        .poll(async () => {
          const b = (await dock.boundingBox())!;
          return Math.round(915 - (b.y + b.height));
        })
        .toBeLessThanOrEqual(40);
      const b = (await dock.boundingBox())!;
      expect(b.width).toBeLessThanOrEqual(412);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
      await dock.locator('[data-id="calendar"]').tap();
      await expect(page.locator('main[data-view="calendar"]')).toBeVisible();
      await expect(dock.locator('[data-id="calendar"]')).toHaveAttribute("aria-current", "page");
    });
  });
});
