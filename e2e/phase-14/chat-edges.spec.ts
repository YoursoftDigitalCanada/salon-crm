// QA edge cases for Phase 14 team chat in the browser (Dev B): HTML and script in a message (and a channel name) are
// shown as text and never run; unread badges move live for two people at once; and Messages says so when the API
// fails (the thread failing to load, a send failing) instead of looking empty or losing what was typed.
import { type Browser, expect, type Page, test } from "@playwright/test";
import { API, type Owner, PASSWORD, registerOwner, uniqueEmail, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function mailLink(page: Page, to: string): Promise<string> {
  for (let i = 0; i < 200; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=invitation`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no invitation to ${to}`);
}

/** A stylist joins by invitation and signs in, in a browser page of their own (as e2e/phase-14/chat.spec.ts). */
async function stylistJoins(page: Page, browser: Browser, owner: Owner): Promise<{ p: Page; id: string }> {
  const email = uniqueEmail("stylist");
  expect((await page.request.post(`${API}/invitations`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB }, data: { email, role: "staff" } })).status()).toBe(201);
  const link = await mailLink(page, email);
  const p = await browser.newPage({ locale: "en-GB" });
  await p.emulateMedia({ reducedMotion: "reduce" });
  await p.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await p.getByLabel("Your name").fill("Asha");
  await p.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await p.getByRole("button", { name: "Accept and join" }).click();
  await expect(p.locator('main[data-view="dashboard"]')).toBeVisible();
  const people = (await (await page.request.get(`${API}/chat/people`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB } })).json()).data as Array<{ userId: string; name: string }>;
  return { p, id: people.find((x) => x.name === "Asha")!.userId };
}

const auth = (o: Owner) => ({ authorization: `Bearer ${o.token}`, origin: WEB });
const convs = (p: Page) => p.getByRole("list", { name: "Conversations" });
const chatBody = (p: Page) => p.locator(".ms-body");
async function generalId(page: Page, o: Owner): Promise<string> {
  const list = (await (await page.request.get(`${API}/chat/channels`, { headers: auth(o) })).json()).data as Array<{ id: string; kind: string }>;
  return list.find((c) => c.kind === "general")!.id;
}

test.describe("team chat edges", () => {
  test("HTML and script in a message or a channel name show as text and never run", async ({ page }) => {
    const owner = await registerOwner(page);
    const XSS = `<img src=x onerror="window.__qaXss='img'"><script>window.__qaXss='script'</script><b>bold?</b>`;
    const NAME = `<i onmouseover="window.__qaXss='name'">ops</i>`;
    const g = await generalId(page, owner);
    expect((await page.request.post(`${API}/chat/channels/${g}/messages`, { headers: auth(owner), data: { body: XSS } })).status()).toBe(201);
    expect((await page.request.post(`${API}/chat/channels`, { headers: auth(owner), data: { kind: "channel", name: NAME, memberIds: [] } })).status()).toBe(201);

    await page.goto(`${WEB}/messages`);
    await convs(page).getByRole("button", { name: /# General/ }).click();
    await expect(chatBody(page).getByText(XSS, { exact: true })).toBeVisible();
    // Typed in the composer too.
    const box = page.getByLabel("Message General", { exact: true });
    const typed = `<svg onload="window.__qaXss='svg'"></svg>&lt;tag&gt;`;
    await box.fill(typed);
    await box.press("Enter");
    await expect(chatBody(page).getByText(typed, { exact: true })).toBeVisible();
    // The channel with an HTML name is listed by its literal name; hovering it runs nothing.
    const named = convs(page).getByRole("button").filter({ hasText: NAME });
    await expect(named).toBeVisible();
    await named.hover();
    await named.click();

    expect(await page.evaluate(() => (window as unknown as { __qaXss?: string }).__qaXss)).toBeUndefined();
    await expect(page.locator('.ms-body img[src="x"], .ms-body script, .ms-body svg[onload], .ms-convs i[onmouseover]')).toHaveCount(0);
  });

  test("unread badges move live for two people at once, and clear when each opens the conversation", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const { p: asha, id: ashaId } = await stylistJoins(page, browser, owner);
    expect((await page.request.post(`${API}/chat/channels`, { headers: auth(owner), data: { kind: "dm", userId: ashaId } })).status()).toBe(201);

    await page.goto(`${WEB}/messages`);
    await asha.goto(`${WEB}/messages`);
    // The owner reads General; Asha reads the DM.
    await convs(page).getByRole("button", { name: /# General/ }).click();
    await expect(page.getByLabel("Message General", { exact: true })).toBeVisible();
    await convs(asha).getByRole("button", { name: /Owner E2E/ }).click();
    await expect(asha.getByLabel("Message Owner E2E", { exact: true })).toBeVisible();

    const ownerBox = page.getByLabel("Message General", { exact: true });
    const ashaBox = asha.getByLabel("Message Owner E2E", { exact: true });
    const generalOnAsha = convs(asha).getByRole("button", { name: /# General/ });
    const dmOnOwner = convs(page).getByRole("button").filter({ hasText: "Asha" });

    await ownerBox.fill("first in general");
    await ownerBox.press("Enter");
    await expect(generalOnAsha.getByLabel("1 unread")).toBeVisible();
    await ownerBox.fill("second in general");
    await ownerBox.press("Enter");
    await expect(generalOnAsha.getByLabel("2 unread")).toBeVisible();

    // At the same time the other way: Asha writes in the DM; the owner (in General) sees its badge.
    await ashaBox.fill("dm one");
    await ashaBox.press("Enter");
    await ashaBox.fill("dm two");
    await ashaBox.press("Enter");
    await ashaBox.fill("dm three");
    await ashaBox.press("Enter");
    await expect(dmOnOwner.getByLabel("3 unread")).toBeVisible();
    // Their own messages never count for themselves.
    await expect(convs(asha).getByRole("button", { name: /Owner E2E/ }).getByLabel(/unread/)).toHaveCount(0);
    await expect(convs(page).getByRole("button", { name: /# General/ }).getByLabel(/unread/)).toHaveCount(0);

    // Each opens the other conversation: the badge goes, and stays gone after a reload (it was read on the server).
    await generalOnAsha.click();
    await expect(chatBody(asha).getByText("second in general", { exact: true })).toBeVisible();
    await dmOnOwner.click();
    await expect(chatBody(page).getByText("dm three", { exact: true })).toBeVisible();
    await asha.reload();
    await page.reload();
    await expect(convs(asha).getByRole("button", { name: /# General/ })).toBeVisible();
    await expect(convs(asha).getByRole("button", { name: /# General/ }).getByLabel(/unread/)).toHaveCount(0);
    await expect(convs(page).getByRole("button").filter({ hasText: "Asha" }).getByLabel(/unread/)).toHaveCount(0);
    await asha.close();
  });

  test("Messages when the API 500s: the thread says it failed; a failed send says so and keeps the text", async ({ page }) => {
    const owner = await registerOwner(page);
    const g = await generalId(page, owner);
    expect((await page.request.post(`${API}/chat/channels/${g}/messages`, { headers: auth(owner), data: { body: "an older message" } })).status()).toBe(201);
    const OUTAGE = "QA outage: messages are down";
    let threadDown = true;
    let sendDown = true;
    await page.route(/\/api\/v1\/chat\/channels\/[0-9a-f-]{36}\/messages(\?.*)?$/, (route) => {
      const m = route.request().method();
      if ((m === "GET" && threadDown) || (m === "POST" && sendDown))
        return route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: OUTAGE } }) });
      return route.continue();
    });
    await page.goto(`${WEB}/messages`);
    await convs(page).getByRole("button", { name: /# General/ }).click();
    await expect(chatBody(page).getByRole("alert").filter({ hasText: /QA outage|Something went wrong/ })).toBeVisible({ timeout: 15_000 });
    // Not the empty "say hello" state, and the conversation list still works.
    await expect(page.getByText("Welcome to General")).toHaveCount(0);
    await expect(convs(page).getByRole("button", { name: /# General/ })).toBeVisible();

    // Sending while it's down: an error toast, and the text is still in the box.
    const box = page.getByLabel("Message General", { exact: true });
    await box.fill("please don't lose me");
    await box.press("Enter");
    await expect(page.getByText("Couldn’t do that")).toBeVisible();
    await expect(box).toHaveValue("please don't lose me");

    // Back up: the thread loads and the send goes through.
    threadDown = false;
    sendDown = false;
    await page.reload();
    await convs(page).getByRole("button", { name: /# General/ }).click();
    await expect(chatBody(page).getByText("an older message", { exact: true })).toBeVisible();
  });
});
