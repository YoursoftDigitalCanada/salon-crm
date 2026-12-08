// Phase 12 browser test call (PLAN.md §8 "AI Agent … browser test call"; review log #74, step 6): the owner talks to the
// salon's AI receptionist from Settings → AI receptionist with Chromium's fake microphone (a tone on macOS, below), against the voice service's
// local OpenAI stand-in (AI_MODE=fake, which answers with silence). The call connects, is ended from the page, and is
// saved as a completed browser call. A refused microphone is explained and starts no call.
import { expect, type Page, test } from "@playwright/test";
import { sql } from "../support/db";
import { registerOwner, WEB } from "../support/session";

/**
 * The microphone: Chromium's fake capture device (`--use-fake-ui-for-media-stream --use-fake-device-for-media-stream`)
 * on Linux, where CI runs. On macOS headless Chromium (159, checked 2026-12-08) that device never answers getUserMedia
 * and stalls the page's audio altogether, so there the page gets a 440 Hz tone from Web Audio instead: the same kind of
 * MediaStream, going through the same encoder and WebSocket. To be confirmed on the lead's CI run that the fake device
 * path passes on Linux.
 */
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

test("talk to the AI receptionist from the browser: it connects, ends, and the call is saved", async ({ page }) => {
  await microphone(page);
  const owner = await registerOwner(page, { timezone: "America/Toronto" });
  const agentId = await receptionist(owner.tenantId, "Maya");
  await page.goto(`${WEB}/settings/ai`);
  const row = page.getByTestId("ai-test-call");
  await expect(row).toContainText("Maya");
  await expect(page.getByTestId("ai-test-status")).toHaveText("Ready");

  await row.getByRole("button", { name: "Start test call" }).click();
  await expect(page.getByTestId("ai-test-status")).toHaveText("Connected: speak now", { timeout: 15_000 });
  await expect(row).toContainText("On a call");
  const [live] = await sql<{ status: string; provider: string; answered_by: string }>("SELECT status, provider, answered_by FROM calls WHERE tenant_id = $1 AND agent_id = $2", [owner.tenantId, agentId]);
  expect(live).toEqual({ status: "in_progress", provider: "browser", answered_by: "ai" });
  // The microphone's audio reaches the voice service while connected (a second or so of it).
  await page.waitForTimeout(1_000);

  await row.getByRole("button", { name: "End call" }).click();
  await expect(page.getByText("Call ended.")).toBeVisible();
  await expect(page.getByTestId("ai-test-status")).toHaveText("Ready");
  await expect
    .poll(async () => (await sql<{ status: string }>("SELECT status FROM calls WHERE tenant_id = $1 AND agent_id = $2", [owner.tenantId, agentId]))[0]?.status)
    .toBe("completed");
  const [done] = await sql<{ direction: string; from_e164: string; end_reason: string; duration_s: number | null; ended_at: Date | null }>(
    "SELECT direction, from_e164, end_reason, duration_s, ended_at FROM calls WHERE tenant_id = $1 AND agent_id = $2",
    [owner.tenantId, agentId],
  );
  expect(done).toMatchObject({ direction: "inbound", from_e164: "browser", end_reason: "caller_hung_up" });
  expect(done!.duration_s).toBeGreaterThanOrEqual(1);
  expect(done!.ended_at).toBeTruthy();
});

test("a refused microphone is explained, and no call is started", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException("Permission denied", "NotAllowedError"));
  });
  const owner = await registerOwner(page, { timezone: "America/Toronto" });
  await receptionist(owner.tenantId, "Maya");
  await page.goto(`${WEB}/settings/ai`);
  await page.getByRole("button", { name: "Start test call" }).click();
  await expect(page.getByRole("alert")).toHaveText(/Microphone access is blocked/);
  expect(await sql("SELECT id FROM calls WHERE tenant_id = $1", [owner.tenantId])).toEqual([]);
});

test("without a receptionist, says so", async ({ page }) => {
  await registerOwner(page);
  await page.goto(`${WEB}/settings/ai`);
  await expect(page.getByText("You don't have an AI receptionist yet.")).toBeVisible();
  await expect(page.getByRole("button", { name: "Start test call" })).toHaveCount(0);
});
