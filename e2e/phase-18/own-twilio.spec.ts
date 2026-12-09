// Phase 18A Settings → Channels → Phone calls: the owner connects the salon's own Twilio account for AI calls (keys
// Twilio refuses are explained on the token field), adds one of its numbers (one not in the account is refused),
// copies the incoming calls URL, rings their own phone with a test call from that number, removes the number and
// disconnects. CHANNELS_MODE=fake stands in for Twilio and keeps what would have been sent.
import { expect, test } from "@playwright/test";
import { sql } from "../support/db";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("connect Twilio for calls, add a number, test call, remove, disconnect", async ({ page }) => {
  const owner = await registerOwner(page, { timezone: "America/Toronto" });
  // A live receptionist to answer the number.
  await sql("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live')", [owner.tenantId]);
  const hex = () => [...Array(32)].map(() => "0123456789abcdef"[Math.floor(Math.random() * 16)]).join("");
  const sid = `AC${hex()}`;
  const number = `+1437${String(1_000_000 + Math.floor(Math.random() * 8_999_998)).padStart(7, "0")}`.replace(/9999$/, "9998");
  await page.goto(`${WEB}/settings/channels`);

  const connect = page.getByRole("form", { name: "Connect Phone calls (Twilio)" });
  await connect.getByLabel("Account SID").fill(sid);
  await connect.getByLabel("Auth Token").fill("0".repeat(32));
  await connect.getByRole("button", { name: "Connect Phone calls (Twilio)" }).click();
  await expect(connect.getByText(/^Twilio didn't accept these keys/)).toBeVisible();
  await connect.getByLabel("Auth Token").fill("0123456789abcdef0123456789abcdef");
  await connect.getByRole("button", { name: "Connect Phone calls (Twilio)" }).click();
  await expect(page.getByTestId("channel-voice")).toContainText(`AC…${sid.slice(-4)}`);
  await expect(page.getByTestId("channel-voice")).toContainText("Connected");
  await expect(page.getByTestId("voice-webhook-url")).toHaveText("http://localhost:4100/api/v1/twilio/incoming");

  // A number not in the account (the stand-in: one ending in 9999), then one that is.
  const add = page.getByRole("form", { name: "Add number" });
  await add.getByLabel("Number").fill("+14375559999");
  await add.getByRole("button", { name: "Add number" }).click();
  await expect(add.getByText(/^This number isn't in your Twilio account/)).toBeVisible();
  await add.getByLabel("Number").fill(number);
  await add.getByRole("button", { name: "Add number" }).click();
  await expect(page.getByTestId("voice-number")).toContainText(number);
  await expect(page.getByTestId("voice-number")).toContainText("Maya");

  // The test call: the receptionist rings the owner's phone from the salon's number, through the salon's account.
  const ring = page.getByRole("form", { name: "Test call to my phone" });
  await ring.getByLabel("Your phone").fill("+14165550142");
  await ring.getByRole("button", { name: "Test call to my phone" }).click();
  await expect(ring.getByText(`Calling +14165550142 from ${number}.`)).toBeVisible();
  const calls = (await (await page.request.get(`${API}/dev/channels?provider=twilio&account=${sid}`)).json()).data.filter((c: { method: string }) => c.method === "Calls");
  expect(calls[0].body).toMatchObject({ To: "+14165550142", From: number });

  // Can't disconnect while the number is there; remove it first (asked), then disconnect.
  await page.getByTestId("channel-voice").getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toBeVisible();
  await page.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
  await page.getByTestId("voice-number").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("dialog")).toContainText(`Remove ${number}?`);
  // The test call is still ringing (the stand-in Twilio never hangs up), so the number can't go yet (review fix).
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByRole("dialog").getByRole("alert")).toContainText("A call on this number is still going");
  await expect(page.getByTestId("voice-number")).toHaveCount(1);
  // Twilio reports the call over (what its status callback records); now it can be removed.
  await sql("UPDATE calls SET status = 'completed', updated_at = now() WHERE tenant_id = $1 AND phone_number_id = (SELECT id FROM phone_numbers WHERE tenant_id = $1 AND e164 = $2)", [owner.tenantId, number]);
  await page.getByRole("dialog").getByRole("button", { name: "Remove" }).click();
  await expect(page.getByTestId("voice-number")).toHaveCount(0);
  await page.getByTestId("channel-voice").getByRole("button", { name: "Disconnect" }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByTestId("channel-voice")).toHaveCount(0);
  await expect(page.getByRole("form", { name: "Connect Phone calls (Twilio)" })).toBeVisible();
});
