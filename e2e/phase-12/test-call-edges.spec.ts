// Phase 12 edge cases around the browser test call and the knowledge base (PLAN.md §8 "AI Agent … browser test call";
// review log #74, steps 5 and 6), against the production builds and the voice service's local OpenAI stand-in: the
// receptionist picked is the one called, a second call after the first ends starts afresh, a member without settings
// access can't start a call or sync the knowledge, another salon can't start this salon's call, and a price saved on
// the dashboard reaches the knowledge the AI searches.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, PASSWORD, registerOwner, uniqueEmail, uniqueIp, WEB } from "../support/session";

// As browser-test-call.spec.ts: Chromium's fake microphone on Linux, a Web Audio tone on macOS.
const FAKE_DEVICE = process.platform === "linux";
test.use({
  locale: "en-GB",
  permissions: ["microphone"],
  ...(FAKE_DEVICE ? { launchOptions: { args: ["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"] } } : {}),
});
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

async function microphone(page: Page) {
  if (FAKE_DEVICE) return;
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => {
      const ctx = new AudioContext();
      const tone = ctx.createOscillator();
      const out = ctx.createMediaStreamDestination();
      tone.connect(out);
      tone.start();
      return out.stream;
    };
  });
}

/** Receptionists are made on the AI Agent page (not built yet): straight into the table. */
async function receptionist(tenantId: string, name: string) {
  const [a] = await sql<{ id: string }>("INSERT INTO agents (tenant_id, name, status, greeting) VALUES ($1, $2, 'live', 'Thanks for calling!') RETURNING id", [tenantId, name]);
  return a!.id;
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}`, origin: WEB });

async function mailLink(page: Page, to: string, kind: string): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const m = (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(to)}&kind=${kind}`)).json()).data[0];
    if (m) return m.link as string;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`no ${kind} mail to ${to}`);
}

test("with two receptionists the one picked is called, and a second call after the first ends starts afresh", async ({ page }) => {
  await microphone(page);
  const owner = await registerOwner(page, { timezone: "America/Toronto" });
  const maya = await receptionist(owner.tenantId, "Maya");
  const ravi = await receptionist(owner.tenantId, "Ravi");
  await page.goto(`${WEB}/settings/ai`);
  const row = page.getByTestId("ai-test-call");
  await expect(row).toContainText("Maya");
  await page.getByLabel("Receptionist").selectOption({ label: "Ravi" });
  await expect(row).toContainText("Ravi");

  for (let n = 1; n <= 2; n++) {
    await row.getByRole("button", { name: "Start test call" }).click();
    await expect(page.getByTestId("ai-test-status")).toHaveText("Connected: speak now", { timeout: 15_000 });
    // While a call is on, the other receptionist can't be picked.
    await expect(page.getByRole("option", { name: "Maya" })).toBeDisabled();
    await row.getByRole("button", { name: "End call" }).click();
    await expect(page.getByText("Call ended.")).toBeVisible();
    await expect(page.getByTestId("ai-test-status")).toHaveText("Ready");
    await expect
      .poll(async () => (await sql<{ n: number }>("SELECT count(*)::int AS n FROM calls WHERE tenant_id = $1 AND agent_id = $2 AND status = 'completed'", [owner.tenantId, ravi]))[0]?.n)
      .toBe(n);
  }
  const calls = await sql<{ agent_id: string; status: string; end_reason: string; provider: string }>("SELECT agent_id, status, end_reason, provider FROM calls WHERE tenant_id = $1 ORDER BY created_at", [owner.tenantId]);
  expect(calls).toEqual([
    { agent_id: ravi, status: "completed", end_reason: "caller_hung_up", provider: "browser" },
    { agent_id: ravi, status: "completed", end_reason: "caller_hung_up", provider: "browser" },
  ]);
  expect(calls.some((c) => c.agent_id === maya)).toBe(false);
});

test("a receptionist (no settings access) sees the panel read-only and is refused a test call and a knowledge sync", async ({ page, browser }) => {
  const owner = await registerOwner(page);
  const agentId = await receptionist(owner.tenantId, "Maya");
  const email = uniqueEmail("desk");
  expect((await page.request.post(`${API}/invitations`, { headers: bearer(owner.token), data: { email, role: "receptionist" } })).status()).toBe(201);
  const link = await mailLink(page, email, "invitation");
  const desk = await browser.newPage();
  await desk.emulateMedia({ reducedMotion: "reduce" });
  await desk.goto(link.replace(/^https?:\/\/[^/]+/, WEB));
  await desk.getByLabel("Your name").fill("Dee Desk");
  await desk.getByLabel("Password", { exact: true }).fill(PASSWORD);
  await desk.getByRole("button", { name: "Accept and join" }).click();
  await expect(desk.locator('main[data-view="dashboard"]')).toBeVisible();

  await desk.goto(`${WEB}/settings/ai`);
  await expect(desk.getByText("Only owners and managers can change these settings.")).toBeVisible();
  await expect(desk.getByRole("button", { name: "Start test call" })).toHaveCount(0);

  const login = await desk.request.post(`${API}/auth/login`, { headers: { origin: WEB, "x-forwarded-for": uniqueIp() }, data: { email, password: PASSWORD } });
  expect(login.status()).toBe(200);
  const token = (await login.json()).accessToken as string;
  expect((await desk.request.post(`${API}/agents/${agentId}/test-call`, { headers: bearer(token) })).status()).toBe(403);
  expect((await desk.request.get(`${API}/agents`, { headers: bearer(token) })).status()).toBe(403);
  expect((await desk.request.post(`${API}/kb/sync-from-crm`, { headers: bearer(token) })).status()).toBe(403);
  expect(await sql("SELECT id FROM calls WHERE tenant_id = $1", [owner.tenantId])).toEqual([]);
  await desk.close();
});

test("another salon's owner can't start this salon's test call, and nothing is saved for either salon", async ({ page, browser }) => {
  const owner = await registerOwner(page);
  const agentId = await receptionist(owner.tenantId, "Maya");
  const other = await browser.newPage();
  const stranger = await registerOwner(other, { businessName: "Other Salon" });
  const r = await other.request.post(`${API}/agents/${agentId}/test-call`, { headers: bearer(stranger.token) });
  expect(r.status()).toBe(404);
  expect(JSON.stringify(await r.json())).not.toContain("url");
  // Their own list doesn't show it either.
  expect((await (await other.request.get(`${API}/agents`, { headers: bearer(stranger.token) })).json()).data).toEqual([]);
  expect(await sql("SELECT id FROM calls WHERE tenant_id = ANY($1::uuid[])", [[owner.tenantId, stranger.tenantId]])).toEqual([]);
  // A made-up id is refused cleanly too.
  expect((await page.request.post(`${API}/agents/not-a-uuid/test-call`, { headers: bearer(owner.token) })).status()).toBe(400);
  await other.close();
});

test("a price saved on the dashboard reaches the knowledge the AI searches when the owner syncs it", async ({ page }) => {
  const owner = await registerOwner(page);
  const auth = bearer(owner.token);
  const svc = await page.request.post(`${API}/services`, { headers: auth, data: { name: "Hydra Facial", durationMin: 45, price: "1500" } });
  expect(svc.status()).toBe(201);
  const serviceId = (await svc.json()).id as string;
  const person = await page.request.post(`${API}/staff`, { headers: auth, data: { name: "Asha" } });
  const staffId = (await person.json()).id as string;
  expect((await page.request.put(`${API}/staff/${staffId}/services`, { headers: auth, data: { services: [{ serviceId }] } })).status()).toBe(200);
  const content = async () => (await sql<{ content: string }>("SELECT content FROM knowledge_documents WHERE tenant_id = $1 AND source_url = $2", [owner.tenantId, `crm:service:${serviceId}`]))[0]?.content ?? "";

  const first = await page.request.post(`${API}/kb/sync-from-crm`, { headers: auth });
  expect(first.status()).toBe(200);
  expect(await first.json()).toMatchObject({ status: "done" });
  expect(await content()).toMatch(/Price: .*1,?500\.00\./);

  // The new price, saved as the Services screen saves it: the knowledge follows (by itself, or on demand).
  expect((await page.request.patch(`${API}/services/${serviceId}`, { headers: auth, data: { price: "1750" } })).status()).toBe(200);
  const again = await page.request.post(`${API}/kb/sync-from-crm`, { headers: auth });
  expect(again.status()).toBe(200);
  await expect.poll(content).toMatch(/Price: .*1,?750\.00\./);
  expect(await content()).not.toContain("1,500");
  expect((await sql<{ n: number }>("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'knowledge.synced'", [owner.tenantId]))[0]!.n).toBeGreaterThanOrEqual(2);
});
