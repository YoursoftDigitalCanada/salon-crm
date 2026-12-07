// Live provider checks (pnpm test:live; PLAN.md review log #26, GO_LIVE.md §4). Each block talks to the real service
// with the keys in the repo's .env and is skipped when those keys (or its test target) are missing, so a machine
// without secrets reports skips, not failures. Services that arrive with later phases are listed as todo until built.
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { Env } from "../../src/env";
import { MailService } from "../../src/modules/mail/mail.service";
import { S3StorageProvider } from "../../src/modules/storage/s3-storage.provider";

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
      const mail = new MailService({ ...env(), MAIL_TRANSPORT: "resend" }, null as never);
      await expect(
        mail.send({
          to: e.LIVE_TEST_EMAIL_TO!,
          subject: `Salon CRM live test ${stamp()}`,
          text: "If you can read this, Resend sending works.",
          html: "<p>If you can read this, Resend sending works.</p>",
          kind: "live_test",
        }),
      ).resolves.toBeUndefined();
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

describe("File storage (Cloudflare R2)", () => {
  when(
    has(
      "R2_ENDPOINT",
      "R2_BUCKET",
      "R2_PRIVATE_BUCKET",
      "R2_ACCESS_KEY_ID",
      "R2_SECRET_ACCESS_KEY",
      "STORAGE_PUBLIC_URL",
    ),
  )(
    "uploads a public file (loadable from its URL) and a private one (readable only through the API), then removes both",
    async () => {
      const s = new S3StorageProvider(env());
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

describe("Bot check (Cloudflare Turnstile)", () => {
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

// Arrive with their phases; each becomes a real check like the ones above when its provider is built.
describe("Payments", () => {
  it.todo("Stripe: a test payment for a booking deposit, its webhook, and a refund (Phase 7–8)");
  it.todo("Stripe: a subscription checkout and its webhook (Phase 16)");
  it.todo("Razorpay (India): a test payment, webhook and refund (Phase 7–8)");
});
describe("Messaging", () => {
  it.todo("Twilio SMS: a real text to LIVE_TEST_PHONE and its delivery status callback (Phase 10)");
  it.todo("MSG91 (India): a DLT template text to LIVE_TEST_PHONE (Phase 10)");
  it.todo("Telegram and Viber: a message to a test chat (Phase 10)");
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
