// Live provider checks (pnpm test:live; PLAN.md review log #26, GO_LIVE.md §4). Each block talks to the real service
// with the keys in the repo's .env and is skipped when those keys (or its test target) are missing, so a machine
// without secrets reports skips, not failures. Services that arrive with later phases are listed as todo until built.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { type Env, s3Settings } from "../../src/env";
import { MailService } from "../../src/modules/mail/mail.service";
import { S3StorageProvider } from "../../src/modules/storage/s3-storage.provider";
import Stripe from "stripe";
import { RazorpayDeposits, StripeDeposits } from "../../src/modules/payments/providers";
import { type Fetch, msg91SendSms, telegramBotInfo, telegramSend, twilioSendSms, viberBotInfo, viberSend } from "@salon/channels";

const ENV_FILE = resolve(__dirname, "../../../../.env");
if (existsSync(ENV_FILE)) process.loadEnvFile(ENV_FILE);
const e = process.env;
const has = (...keys: string[]) => keys.every((k) => !!e[k]?.trim());
const when = (ok: boolean) => (ok ? it : it.skip);
const stamp = () =>
  `${new Date().toISOString().replace(/[:.]/g, "-")}-${Math.random().toString(36).slice(2, 8)}`;
const env = () => ({ ...e }) as unknown as Env;

describe("Email (Resend)", () => {
  when(has("RESEND_API_KEY", "MAIL_FROM", "LIVE_TEST_EMAIL_TO"))(
    "sends a real email from MAIL_FROM to LIVE_TEST_EMAIL_TO",
    async () => {
      // Phase 18B: MailService also reads salon senders (Prisma), not used by the platform's send().
      const mail = new MailService({ ...env(), MAIL_TRANSPORT: "resend" }, null as never, null as never);
      await expect(
        mail.send({
          to: e.LIVE_TEST_EMAIL_TO!,
          subject: `Salon CRM live test ${stamp()}`,
          text: "If you can read this, Resend sending works.",
          html: "<p>If you can read this, Resend sending works.</p>",
          kind: "live_test",
        }),
      ).resolves.toMatchObject({ via: "platform" });
    },
  );
});

describe("Google (sign-in client + Calendar)", () => {
  when(has("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"))(
    "Google accepts the OAuth client id and secret (a made-up code is refused as a bad grant, not a bad client)",
    async () => {
      const r = await fetch(e.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: e.GOOGLE_CLIENT_ID!,
          client_secret: e.GOOGLE_CLIENT_SECRET!,
          code: "live-test-not-a-real-code",
          grant_type: "authorization_code",
          redirect_uri: `${(e.API_PUBLIC_URL ?? "").replace(/\/$/, "")}/api/v1/auth/google/callback`,
        }),
      });
      const body = (await r.json()) as { error?: string };
      expect(body.error).toBe("invalid_grant");
    },
  );

  when(has("GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "LIVE_TEST_GOOGLE_REFRESH_TOKEN"))(
    "calendar sync: with a stylist's refresh token, creates, reads and deletes an event on their primary calendar",
    async () => {
      const tok = await fetch(e.GOOGLE_TOKEN_URL ?? "https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: e.GOOGLE_CLIENT_ID!,
          client_secret: e.GOOGLE_CLIENT_SECRET!,
          refresh_token: e.LIVE_TEST_GOOGLE_REFRESH_TOKEN!,
          grant_type: "refresh_token",
        }),
      });
      expect(tok.status).toBe(200);
      const { access_token } = (await tok.json()) as { access_token: string };
      const api = e.GOOGLE_CALENDAR_API_URL ?? "https://www.googleapis.com/calendar/v3";
      const auth = { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" };
      const start = new Date(Date.now() + 7 * 86_400_000);
      const made = await fetch(`${api}/calendars/primary/events`, {
        method: "POST",
        headers: auth,
        body: JSON.stringify({
          summary: `Salon CRM live test ${stamp()}`,
          start: { dateTime: start.toISOString() },
          end: { dateTime: new Date(start.getTime() + 1_800_000).toISOString() },
        }),
      });
      expect(made.status).toBe(200);
      const { id } = (await made.json()) as { id: string };
      expect((await fetch(`${api}/calendars/primary/events/${id}`, { headers: auth })).status).toBe(
        200,
      );
      expect(
        (await fetch(`${api}/calendars/primary/events/${id}`, { method: "DELETE", headers: auth }))
          .status,
      ).toBe(204);
    },
  );
});

// Any S3-compatible store (review log #80): the S3_* variables, each falling back to its older R2_* name.
const s3 = s3Settings(e);
describe("File storage (S3-compatible)", () => {
  when(
    !!(s3.endpoint && s3.region && s3.bucket && s3.privateBucket && s3.accessKeyId && s3.secretAccessKey) &&
      has("STORAGE_PUBLIC_URL"),
  )(
    "uploads a public file (loadable from its URL) and a private one (readable only through the API), then removes both",
    async () => {
      const s = new S3StorageProvider({ ...env(), STORAGE_DRIVER: e.STORAGE_DRIVER === "r2" ? "r2" : "s3" } as Env);
      const id = stamp().toLowerCase();
      const pub = `live-test/${id}.txt`;
      const priv = `private/live-test/${id}.txt`;
      const body = Buffer.from(`live ${id}`);
      try {
        await s.upload({ key: pub, body, contentType: "text/plain", contentLength: body.length });
        await s.upload({ key: priv, body, contentType: "text/plain", contentLength: body.length });
        const r = await fetch(s.publicUrl(pub));
        expect(r.status).toBe(200);
        expect(await r.text()).toBe(`live ${id}`);
        expect((await s.read(priv))?.toString()).toBe(`live ${id}`);
        // the private bucket has no public URL: the same key under the public host is not there
        expect(
          (await fetch(`${e.STORAGE_PUBLIC_URL!.replace(/\/$/, "")}/${priv}`)).status,
        ).not.toBe(200);
      } finally {
        await s.delete(pub);
        await s.delete(priv);
      }
      expect(await s.read(priv)).toBeNull();
    },
  );
});

describe("Bot check (Turnstile)", () => {
  when(has("TURNSTILE_SECRET"))(
    "Cloudflare accepts the secret (a made-up token is refused as a bad response, not a bad secret)",
    async () => {
      const r = await fetch(
        e.TURNSTILE_VERIFY_URL ?? "https://challenges.cloudflare.com/turnstile/v0/siteverify",
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            secret: e.TURNSTILE_SECRET!,
            response: "live-test-not-a-real-token",
          }),
        },
      );
      const body = (await r.json()) as { success: boolean; "error-codes": string[] };
      expect(body.success).toBe(false);
      expect(body["error-codes"]).toContain("invalid-input-response");
      expect(body["error-codes"]).not.toContain("invalid-input-secret");
    },
  );
});

describe("Bot check (hCaptcha)", () => {
  when(has("HCAPTCHA_SECRET"))(
    "hCaptcha accepts the secret (a made-up token is refused as a bad response, not a bad secret)",
    async () => {
      const form = new URLSearchParams({ secret: e.HCAPTCHA_SECRET!, response: "live-test-not-a-real-token" });
      if (e.HCAPTCHA_SITE_KEY) form.set("sitekey", e.HCAPTCHA_SITE_KEY);
      const r = await fetch(e.HCAPTCHA_VERIFY_URL ?? "https://api.hcaptcha.com/siteverify", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: form,
      });
      const body = (await r.json()) as { success: boolean; "error-codes"?: string[] };
      expect(body.success).toBe(false);
      expect(body["error-codes"] ?? []).not.toContain("invalid-input-secret");
      expect(body["error-codes"] ?? []).not.toContain("sitekey-secret-mismatch");
    },
  );
});

// Test-mode keys only: these checks make real API calls but move no real money.
const stripeTest =
  has("LIVE_TEST_STRIPE_SECRET_KEY") && /^(sk|rk)_test_/.test(e.LIVE_TEST_STRIPE_SECRET_KEY ?? "");
const razorpayTest =
  has("LIVE_TEST_RAZORPAY_KEY_ID", "LIVE_TEST_RAZORPAY_KEY_SECRET") &&
  /^rzp_test_/.test(e.LIVE_TEST_RAZORPAY_KEY_ID ?? "");
const checkout = (ref: string, currency: string) => ({
  amountCents: 100,
  currency,
  description: `Live test deposit ${ref}`,
  reference: ref,
  tenantId: "live-test",
  appointmentId: "00000000-0000-4000-8000-000000000000",
  customer: { name: "Live Test", email: null, phone: null },
  successUrl: "https://example.com/paid",
  cancelUrl: "https://example.com/cancelled",
  expiresAt: new Date(Date.now() + 31 * 60_000),
});

describe("Payments", () => {
  when(stripeTest)(
    "Stripe (test mode): the key works, a deposit checkout opens and closes, a test card payment is refunded",
    async () => {
      const cfg = { secretKey: e.LIVE_TEST_STRIPE_SECRET_KEY!, webhookSecret: "whsec_unused_here" };
      const stripe = new StripeDeposits();
      await stripe.check(cfg);
      const ref = `LT${stamp().slice(-6)}`;
      const c = await stripe.createCheckout(cfg, {
        ...checkout(ref, "CAD"),
        appointmentId: crypto.randomUUID(),
        key: `deposit-live-${ref}`,
      });
      expect(c.url).toMatch(/^https:\/\/checkout\.stripe\.com\//);
      await stripe.cancelCheckout(cfg, c.id);
      // A payment with Stripe's published test card, then the refund the deposit code would make.
      const client = new Stripe(cfg.secretKey);
      const pi = await client.paymentIntents.create({
        amount: 100,
        currency: "cad",
        payment_method: "pm_card_visa",
        payment_method_types: ["card"],
        confirm: true,
      });
      expect(pi.status).toBe("succeeded");
      const r = await stripe.refund(cfg, pi.id, 100, "CAD");
      expect(["succeeded", "pending"]).toContain(r.status);
    },
  );
  when(razorpayTest)(
    "Razorpay (test mode): the keys work, a payment link opens and is cancelled",
    async () => {
      const cfg = {
        keyId: e.LIVE_TEST_RAZORPAY_KEY_ID!,
        keySecret: e.LIVE_TEST_RAZORPAY_KEY_SECRET!,
        webhookSecret: "unused",
      };
      const rz = new RazorpayDeposits();
      await rz.check(cfg);
      const c = await rz.createCheckout(cfg, {
        ...checkout(`LT${stamp().slice(-6)}`, "INR"),
        appointmentId: crypto.randomUUID(),
        key: `deposit-live-${stamp()}`,
      });
      expect(c.url).toMatch(/^https:\/\/rzp\.io\//);
      await rz.cancelCheckout(cfg, c.id);
    },
  );
  it.todo("Stripe: a subscription checkout and its webhook (Phase 16)");
});
// Arrive with their phases; each becomes a real check like the ones above when its provider is built.
describe("Messaging", () => {
  // A salon's own accounts (Settings → Channels), here as LIVE_TEST_* keys: each text or message is a real one.
  const live: Fetch = (url, init) => fetch(url, { ...init, signal: AbortSignal.timeout(15_000) });
  when(has("LIVE_TEST_TWILIO_ACCOUNT_SID", "LIVE_TEST_TWILIO_AUTH_TOKEN", "LIVE_TEST_TWILIO_FROM", "LIVE_TEST_PHONE"))(
    "Twilio SMS: a real text to LIVE_TEST_PHONE",
    async () => {
      const acct = { accountSid: e.LIVE_TEST_TWILIO_ACCOUNT_SID!, authToken: e.LIVE_TEST_TWILIO_AUTH_TOKEN!, from: e.LIVE_TEST_TWILIO_FROM! };
      const r = await twilioSendSms(live, acct, { to: e.LIVE_TEST_PHONE!, body: `Salon CRM live test ${stamp()}` });
      expect(r.providerId).toMatch(/^SM/);
    },
  );
  when(has("LIVE_TEST_MSG91_AUTHKEY", "LIVE_TEST_MSG91_TEMPLATE_ID", "LIVE_TEST_PHONE"))(
    "MSG91 (India): a DLT template text to LIVE_TEST_PHONE",
    async () => {
      const r = await msg91SendSms(live, { authKey: e.LIVE_TEST_MSG91_AUTHKEY!, templateId: e.LIVE_TEST_MSG91_TEMPLATE_ID! }, { to: e.LIVE_TEST_PHONE!, body: `Salon CRM live test ${stamp()}` });
      expect(r.providerId).toBeTruthy();
    },
  );
  when(has("LIVE_TEST_TELEGRAM_BOT_TOKEN", "LIVE_TEST_TELEGRAM_CHAT_ID"))(
    "Telegram: the bot answers getMe and sends a message to the test chat",
    async () => {
      const bot = await telegramBotInfo(live, e.LIVE_TEST_TELEGRAM_BOT_TOKEN!);
      expect(bot.username).toBeTruthy();
      expect((await telegramSend(live, e.LIVE_TEST_TELEGRAM_BOT_TOKEN!, e.LIVE_TEST_TELEGRAM_CHAT_ID!, `Salon CRM live test ${stamp()}`)).providerId).toBeTruthy();
    },
  );
  when(has("LIVE_TEST_VIBER_TOKEN", "LIVE_TEST_VIBER_USER_ID"))(
    "Viber: the bot's account info and a message to the test user",
    async () => {
      expect((await viberBotInfo(live, e.LIVE_TEST_VIBER_TOKEN!)).name).toBeTruthy();
      expect((await viberSend(live, e.LIVE_TEST_VIBER_TOKEN!, e.LIVE_TEST_VIBER_USER_ID!, `Salon CRM live test ${stamp()}`, "Salon CRM")).providerId).toBeTruthy();
    },
  );
  it.todo(
    "Meta WhatsApp: an approved template to LIVE_TEST_PHONE and its status webhook (Phase 11)",
  );
});
describe("AI and voice", () => {
  it.todo("OpenAI: a short Realtime session answers (Phase 12)");
  it.todo(
    "AI test call: the receptionist answers a call to the Twilio number and books a slot (Phase 12–13)",
  );
  it.todo("Exotel (India): an inbound call reaches the voice service (India launch)");
});
describe("Monitoring", () => {
  it.todo("Sentry: a test error from each app arrives (Phase 17)");
});
