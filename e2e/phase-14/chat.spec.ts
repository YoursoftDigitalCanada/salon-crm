// Phase 14 team chat (PLAN.md §2J "Messages: internal team chat, channels + DMs"; §6 /chat/channels,
// /chat/channels/:id/messages): two teammates talk in General and in a DM, each seeing the other's messages arrive
// live (chat.message on their user rooms), with the unread count on the conversation they aren't reading; the empty
// states of a salon of one; and the page saying so when the API fails (a 500, intercepted) instead of looking empty.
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

/** A stylist joins by invitation and signs in, in a browser page of their own (as e2e/phase-8/commissions.spec.ts). */
async function stylistJoins(page: Page, browser: Browser, owner: Owner): Promise<Page> {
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
  return p;
}

const convs = (p: Page) => p.getByRole("list", { name: "Conversations" });
const chatBody = (p: Page) => p.locator(".ms-body");

async function say(p: Page, label: string, text: string) {
  const box = p.getByLabel(label, { exact: true });
  await box.fill(text);
  await box.press("Enter");
  await expect(chatBody(p).getByText(text, { exact: true })).toBeVisible();
}

test.describe("team chat", () => {
  test("two teammates talk in General and in a DM, live, with unread counts on the other conversation", async ({ page, browser }) => {
    const owner = await registerOwner(page);
    const asha = await stylistJoins(page, browser, owner);

    // Everyone is in General from the start: both open it.
    await page.goto(`${WEB}/messages`);
    await asha.goto(`${WEB}/messages`);
    await expect(convs(page).getByRole("button", { name: /# General/ })).toBeVisible();
    await expect(convs(asha).getByRole("button", { name: /# General/ })).toBeVisible();

    // The owner writes in General; Asha sees it arrive without reloading, and answers.
    await say(page, "Message General", "Morning team, the 10am is running late");
    await expect(chatBody(asha).getByText("Morning team, the 10am is running late", { exact: true })).toBeVisible();
    await expect(chatBody(asha).getByText("Owner E2E")).toBeVisible();
    await say(asha, "Message General", "On it 👍");
    await expect(chatBody(page).getByText("On it 👍", { exact: true })).toBeVisible();

    // Asha starts a DM with the owner from "Your team"; the owner, still in General, sees it appear with 1 unread.
    await asha.locator(".ms-online-row").getByRole("button", { name: "Owner" }).click();
    await expect(asha.getByLabel("Message Owner E2E", { exact: true })).toBeVisible();
    await say(asha, "Message Owner E2E", "Can I leave at 4 today?");
    const dm = convs(page).getByRole("button").filter({ hasText: "Can I leave at 4 today?" });
    await expect(dm).toContainText("Asha");
    await expect(dm.getByLabel("1 unread")).toBeVisible();

    // Opening it reads it: the count goes, the message is there, and the answer reaches Asha live.
    await dm.click();
    await expect(chatBody(page).getByText("Can I leave at 4 today?", { exact: true })).toBeVisible();
    await expect(dm.getByLabel("1 unread")).toHaveCount(0);
    await say(page, "Message Asha", "Yes, of course");
    await expect(chatBody(asha).getByText("Yes, of course", { exact: true })).toBeVisible();

    // The same DM again (from "New message") opens the one conversation, not a second one.
    await asha.locator(".ms-online-row").getByRole("button", { name: "Owner" }).click();
    await expect(convs(asha).getByRole("button", { name: /Owner E2E/ })).toHaveCount(1);
    await asha.close();
  });

  test("a salon of one: General says hello, a search that matches nothing says so", async ({ page }) => {
    await registerOwner(page);
    await page.goto(`${WEB}/messages`);
    await expect(page.getByText("Welcome to General")).toBeVisible();
    await expect(page.getByText("Everyone in the salon is here.")).toBeVisible();
    await expect(convs(page).getByRole("button", { name: /# General/ })).toContainText("Say hello");
    await page.getByPlaceholder("Search conversations…").fill("zzzz");
    await expect(page.getByText("Nothing matches “zzzz”")).toBeVisible();
    await expect(page.getByText("Try another name.")).toBeVisible();
  });

  test("when the API fails, the page says so instead of looking empty", async ({ page }) => {
    await registerOwner(page);
    const OUTAGE = "QA outage: chat is down";
    await page.route(/\/api\/v1\/chat\/channels$/, (route) =>
      route.fulfill({ status: 500, contentType: "application/json", body: JSON.stringify({ error: { code: "INTERNAL", message: OUTAGE } }) }),
    );
    await page.goto(`${WEB}/messages`);
    await expect(page.getByRole("alert").filter({ hasText: /QA outage|Something went wrong/ })).toBeVisible({ timeout: 15_000 });
    await expect(page.getByText("No conversations yet")).toHaveCount(0);
  });
});
