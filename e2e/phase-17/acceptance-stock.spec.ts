// PLAN.md §13 final acceptance, scenario 8: the owner links their own Telegram chat to the salon's Telegram bot (Settings →
// Notifications), a product is used down past its low-stock level and the alert reaches that chat as well as the bell;
// then a purchase order is drafted, sent and received, and the stock is right. CHANNELS_MODE=fake plays Telegram (its
// calls are kept at GET /dev/channels?provider=telegram&account=<bot id>), mail is captured.
import { randomInt } from "node:crypto";
import { expect, type Page, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-CA" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

type TgCall = { provider: string; method: string; account: string; body: Record<string, unknown> };
const tgCalls = async (page: Page, bot: string) => ((await (await page.request.get(`${API}/dev/channels?provider=telegram&account=${bot}`)).json()) as { data: TgCall[] }).data;

test.describe("§13.8 low stock reaches the owner on Telegram; a purchase order puts it right", () => {
  test("§13.8 the owner links Telegram, a product used past its level alerts there and on the bell; a PO received restocks it", async ({ page }) => {
    const o = await registerOwner(page, { businessName: "Stock Salon Toronto", timezone: "America/Toronto" });
    const headers = { origin: WEB, authorization: `Bearer ${o.token}` };
    const call = async <T = { id: string }>(url: string, data?: unknown, method = "post"): Promise<T> => {
      const r = await page.request.fetch(`${API}${url}`, { method, headers, data });
      expect(r.ok(), `${url}: ${await r.text()}`).toBe(true);
      return (await r.json()) as T;
    };

    // The salon's Telegram bot (Settings → Channels, as in phase 10).
    const bot = String(randomInt(10_000_000, 99_999_999));
    await page.goto(`${WEB}/settings/channels`);
    const form = page.getByRole("form", { name: "Connect Telegram" });
    await form.getByLabel("Bot token").fill(`${bot}:AAH4kq2Zx_9fJ-3vYpQrL8sTn0wEbCdUi`);
    await form.getByRole("button", { name: "Connect Telegram" }).click();
    await expect(page.getByTestId("channel-telegram")).toContainText("Connected");
    const secret = (await tgCalls(page, bot)).find((c) => c.method === "setWebhook")!.body.secret_token as string;

    // The owner's own chat: a one-time start link from Settings → Notifications; Telegram sends "/start own_<code>".
    await page.goto(`${WEB}/settings/notifications`);
    const card = page.getByRole("region", { name: "Telegram alerts" }).or(page.locator(".st-card", { hasText: "Telegram alerts" })).first();
    await card.getByRole("button", { name: "Connect my Telegram" }).click();
    const start = (await card.getByTestId("tg-alerts-code").textContent())!.trim();
    expect(start).toMatch(/^\/start own_[23456789A-Z]{8}$/);
    await expect(card.getByRole("link", { name: "Open Telegram" })).toHaveAttribute("href", `https://t.me/salon_${bot}_bot?start=${start.slice("/start ".length)}`);
    const chatId = String(randomInt(100_000_000, 999_999_999));
    const hook = await page.request.post(`${API}/hooks/telegram/${o.tenantId}`, {
      headers: { "x-telegram-bot-api-secret-token": secret },
      data: { update_id: 1, message: { message_id: 1, text: start, chat: { id: Number(chatId), type: "private" }, from: { id: Number(chatId), first_name: "Owner" } } },
    });
    expect(hook.status()).toBe(200);
    await expect(card.getByText("Connected", { exact: true })).toBeVisible();
    await expect(card.getByRole("switch", { name: "Low stock" })).toHaveAttribute("aria-checked", "true");
    const toChat = async () => (await tgCalls(page, bot)).filter((c) => c.method === "sendMessage" && String(c.body.chat_id) === chatId).map((c) => String(c.body.text)).reverse(); // oldest first
    await expect.poll(toChat).toEqual([expect.stringMatching(/^Connected, Owner! Stock Salon Toronto will send you low-stock alerts here\.$/)]);

    // A product used down past its level (4 left, low at 5).
    const oil = await call("/inventory/products", { name: "Argan oil", costPrice: "8", sellPrice: "20", lowStockThreshold: 5, openingStock: "6" });
    await page.goto(`${WEB}/inventory/${oil.id}`);
    const bell = page.getByRole("button", { name: /^Notifications/ });
    const change = page.getByRole("form", { name: "Change stock" });
    await change.getByRole("tab", { name: "Used", exact: true }).click();
    await change.getByLabel(/^How many/).fill("2");
    await change.locator('button[type="submit"]').click();
    await expect(page.getByTestId("branch-stock")).toContainText("Low");
    await expect(bell).toHaveAccessibleName("Notifications, 1 unread");
    // The Telegram message at the stand-in.
    await expect.poll(async () => (await toChat()).length).toBe(2);
    expect((await toChat())[1]).toMatch(/^Running low at Stock Salon Toronto: Argan oil \(4 pcs left, .+\)\.$/);

    // A purchase order: drafted, sent, received in full; the stock is back up (4 + 10).
    const sup = await call("/inventory/suppliers", { name: "Beauty Wholesale" });
    const po = await call<{ id: string; number: string; items: { id: string }[] }>("/inventory/purchase-orders", { supplierId: sup.id, items: [{ productId: oil.id, qty: "10", unitCost: "8" }] });
    await page.goto(`${WEB}/inventory/orders/${po.id}`);
    await page.getByRole("button", { name: "Send order" }).click();
    await expect(page.getByText(`${po.number} sent`)).toBeVisible();
    const receive = page.getByRole("form", { name: "Receive delivery" });
    await expect(receive.getByLabel("Argan oil came in (pcs)")).toHaveValue("10");
    await receive.getByRole("button", { name: "Add to stock" }).click();
    await expect(page.getByText(`${po.number}: all in`)).toBeVisible();
    await expect(page.getByRole("row", { name: "Argan oil" }).getByTestId("received")).toHaveText("10");
    await page.getByRole("row", { name: "Argan oil" }).getByRole("button", { name: "Argan oil" }).click();
    await expect(page.getByTestId("branch-stock")).toContainText("14 pcs");
    await expect(page.getByTestId("branch-stock")).not.toContainText("Low");
    const p = await call<{ stockAllBranches: string }>(`/inventory/products/${oil.id}`, undefined, "get");
    expect(p.stockAllBranches).toBe("14");
    // Back above the level: no new alert.
    expect(await toChat()).toHaveLength(2);
  });
});
