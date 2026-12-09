// Phase 18B Settings → Channels → Email sender: the owner connects the salon's own SMTP server (a refused password is
// explained, the password is never shown again), sends a test email to themselves, sees the sender marked failing
// when it breaks and back once a test works, tries Resend with a domain it hasn't verified, then disconnects.
// CHANNELS_MODE=fake plays the SMTP server and Resend; the dev mailbox (GET /dev/mail) records which sender was used.
import { expect, test } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

test.use({ locale: "en-GB" });
test.beforeEach(async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
});

test("connect an SMTP sender, test it, see it fail and recover, try Resend, disconnect", async ({ page }) => {
  const owner = await registerOwner(page, { businessName: "Studio Nova", timezone: "America/Toronto" });
  const from = `hello.${Date.now().toString(36)}.${process.pid}@salon.test`;
  const mailbox = async (kind: string) =>
    (await (await page.request.get(`${API}/dev/mail?to=${encodeURIComponent(owner.email)}&kind=${kind}`)).json()).data as { sender: { via: string; provider: string | null; from: string } }[];
  await page.goto(`${WEB}/settings/channels`);

  const form = page.getByRole("form", { name: "Connect Email sender" });
  await form.getByLabel("SMTP server").fill("smtp.mailhost.test");
  await form.getByLabel("User name").fill("nova");
  await form.getByLabel("Password").fill("rejected-password");
  await form.getByLabel("From name").fill("Studio Nova");
  await form.getByLabel("From address").fill(from);
  await form.getByLabel("Port").selectOption("587");
  await form.getByLabel("Security").selectOption("starttls");
  await form.getByRole("button", { name: "Connect Email sender" }).click();
  await expect(form.getByRole("alert")).toHaveText("The mail server refused the user name or password (535).");

  // A control character in the name is caught on its field. (A single-line text box drops typed line breaks itself, so a
  // tab stands in: the same rule refuses both, since these values end up in mail headers.)
  await form.getByLabel("Password").fill("a-good-password");
  await form.getByLabel("From name").fill("Studio\tNova");
  await form.getByRole("button", { name: "Connect Email sender" }).click();
  await expect(form.getByText("No line breaks")).toBeVisible();
  await form.getByLabel("From name").fill("Studio Nova");
  await form.getByRole("button", { name: "Connect Email sender" }).click();
  const row = page.getByTestId("channel-email");
  await expect(row).toContainText(from);
  await expect(row).toContainText("SMTP server");
  await expect(row).toContainText("Connected");
  await expect(page.getByRole("form", { name: "Replace Email sender" }).getByLabel("Password")).toHaveValue("");

  // A test email to the signed-in owner, through the salon's own server.
  await page.getByRole("button", { name: "Send a test email to me" }).click();
  await expect(page.getByText(`Sent to ${owner.email}.`)).toBeVisible();
  expect((await mailbox("sender_test"))[0]!.sender).toMatchObject({ via: "salon", provider: "smtp", from: `"Studio Nova" <${from}>` });

  // The server starts refusing the password: the test says why and the sender shows as failing.
  await page.request.post(`${API}/dev/mail/sender-down`, { data: { fromEmail: from, mode: "auth" } });
  await page.getByRole("button", { name: "Send a test email to me" }).click();
  await expect(page.getByText("The mail server refused the user name or password (535).").first()).toBeVisible();
  await expect(row).toContainText("Failing");
  await expect(page.getByText(/The last email failed/)).toBeVisible();
  // Fixed: a good test puts it back.
  await page.request.post(`${API}/dev/mail/sender-down`, { data: { fromEmail: from, mode: null } });
  await page.getByRole("button", { name: "Send a test email to me" }).click();
  await expect(row).toContainText("Connected");
  await expect(page.getByText(/The last email failed/)).toHaveCount(0);

  // Resend with a domain the account hasn't verified isn't kept: the SMTP sender stays.
  const replace = page.getByRole("form", { name: "Replace Email sender" });
  await replace.getByRole("tab", { name: "Resend" }).click();
  await expect(replace.getByLabel("SMTP server")).toHaveCount(0);
  await replace.getByLabel("API key").fill("re_e2e_key_0123456789");
  await replace.getByLabel("From name").fill("Studio Nova");
  await replace.getByLabel("From address").fill("hello@pending.test");
  await replace.getByRole("button", { name: "Replace Email sender" }).click();
  await expect(replace.getByRole("alert")).toHaveText("Resend hasn't verified pending.test yet (not_started). Finish its DNS records in Resend → Domains.");
  await expect(row).toContainText(from);

  // Disconnect: asked first; client emails go back through the platform's sender.
  await row.getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByRole("dialog")).toContainText("Disconnect Email sender?");
  await page.getByRole("dialog").getByRole("button", { name: "Disconnect" }).click();
  await expect(page.getByTestId("channel-email")).toHaveCount(0);
  await expect(page.getByRole("form", { name: "Connect Email sender" })).toBeVisible();
  // Nothing secret ever reached the page.
  const view = await (await page.request.get(`${API}/channels/email`, { headers: { authorization: `Bearer ${owner.token}`, origin: WEB } })).json();
  expect(JSON.stringify(view)).not.toContain("a-good-password");
});
