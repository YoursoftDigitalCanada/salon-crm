// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md
//
// The billing job's emails (Phase 16, Dev A). The worker had no mail of its own: this sends the way the API's
// MailService does (apps/api/src/modules/mail/mail.service.ts), with the same settings (MAIL_TRANSPORT, MAIL_FROM,
// RESEND_API_KEY): "capture" keeps each mail in the same Redis list (dev:mail, read by GET /api/v1/dev/mail), "resend"
// sends through Resend's HTTP API. The layout is the API's templates.ts layout (Pronto's lib/email.ts), copied.
import type { Redis } from "ioredis";

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  kind: string;
  link?: string;
}

export interface MailSettings {
  MAIL_TRANSPORT: "capture" | "resend";
  MAIL_FROM: string;
  RESEND_API_KEY?: string;
}

const BOX = "dev:mail";

export type SendMail = (mail: Mail) => Promise<void>;

export function mailSender(env: MailSettings, redis: Redis, fetchImpl: typeof fetch = fetch): SendMail {
  return async (mail) => {
    if (env.MAIL_TRANSPORT === "capture") {
      await redis
        .multi()
        .lpush(BOX, JSON.stringify({ ...mail, at: new Date().toISOString() }))
        .ltrim(BOX, 0, 499)
        .exec();
      return;
    }
    const res = await fetchImpl("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: env.MAIL_FROM, to: [mail.to], subject: mail.subject, html: mail.html, text: mail.text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 200)}`);
  };
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

interface Body {
  subject: string;
  title: string;
  intro: string;
  button: string;
  note: string;
}

/** The API's templates.ts layout (Pronto's lib/email.ts), without the detail rows. */
function layout(o: { app: string; link: string } & Body): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${esc(o.title)}</title>
</head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:40px 16px;">
    <tr>
      <td align="center">
        <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;border:1px solid #e5e7eb;overflow:hidden;">
          <tr>
            <td style="background:#2563eb;padding:20px 32px;">
              <span style="color:#ffffff;font-size:20px;font-weight:700;">${esc(o.app)}</span>
            </td>
          </tr>
          <tr>
            <td style="padding:32px;">
              <h1 style="margin:0 0 8px;font-size:22px;font-weight:700;color:#111827;">${esc(o.title)}</h1>
              <p style="margin:8px 0 24px;font-size:15px;color:#374151;line-height:1.6;">${esc(o.intro)}</p>
              <a href="${esc(o.link)}"
                 style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;font-size:14px;font-weight:600;text-decoration:none;">
                ${esc(o.button)}
              </a>
              <p style="margin:24px 0 0;font-size:13px;color:#6b7280;line-height:1.6;">${esc(o.note)}</p>
            </td>
          </tr>
          <tr>
            <td style="background:#f9fafb;padding:16px 32px;border-top:1px solid #e5e7eb;">
              <p style="margin:0;font-size:12px;color:#9ca3af;">${esc(o.app)} · Salon management</p>
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>`;
}

function build(kind: string, to: string, app: string, link: string, t: Body): Mail {
  return { to, kind, link, subject: t.subject, html: layout({ app, link, ...t }), text: `${t.title}\n\n${t.intro}\n\n${t.button}: ${link}\n\n${t.note}\n` };
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const day = (d: Date) => new Intl.DateTimeFormat("en-CA", { dateStyle: "long", timeZone: "UTC" }).format(d);

/** The billing notices, one per step of PLAN.md §2A's dunning (kinds as billing_notices.kind). */
export const billingMails = {
  trialEnding: (app: string, to: string, salon: string, link: string, daysLeft: number, endsAt: Date) =>
    build("billing:trial_ending", to, app, link, {
      subject: `${salon}: your free trial ends in ${plural(daysLeft, "day", "days")}`,
      title: "Your free trial is ending",
      intro: `${salon}'s free trial of ${app} ends on ${day(endsAt)}. Choose a plan to keep everything working; after the trial the salon becomes read-only until a plan is paid for.`,
      button: "Choose a plan",
      note: "Your data stays as it is whatever you decide.",
    }),
  trialEnded: (app: string, to: string, salon: string, link: string) =>
    build("billing:trial_ended", to, app, link, {
      subject: `${salon}: your free trial has ended`,
      title: "Your free trial has ended",
      intro: `${salon} is read-only now: everything can be seen, nothing can be changed, nothing is sent to clients and the AI receptionist stops answering (calls are handled as with the AI switched off). Choose a plan to start again at once.`,
      button: "Choose a plan",
      note: "Your data stays as it is.",
    }),
  paymentFailed: (app: string, to: string, salon: string, link: string, readOnlyAt: Date) =>
    build("billing:payment_failed", to, app, link, {
      subject: `${salon}: your payment didn't go through`,
      title: "Your payment didn't go through",
      intro: `We couldn't take ${salon}'s subscription payment. Everything keeps working until ${day(readOnlyAt)}; update the card or pay the invoice before then, or the salon becomes read-only.`,
      button: "Fix billing",
      note: "The payment is tried again automatically by the payment provider.",
    }),
  readOnlySoon: (app: string, to: string, salon: string, link: string, readOnlyAt: Date) =>
    build("billing:read_only_soon", to, app, link, {
      subject: `${salon}: read-only on ${day(readOnlyAt)} unless the payment goes through`,
      title: "Your salon becomes read-only soon",
      intro: `${salon}'s subscription payment is still unpaid. On ${day(readOnlyAt)} the salon becomes read-only: nothing can be changed, nothing is sent to clients and the AI receptionist stops answering.`,
      button: "Fix billing",
      note: "Paying the open invoice puts everything back at once.",
    }),
  readOnly: (app: string, to: string, salon: string, link: string, suspendAt: Date) =>
    build("billing:read_only", to, app, link, {
      subject: `${salon} is read-only: the payment is overdue`,
      title: "Your salon is read-only",
      intro: `${salon}'s subscription payment is overdue, so the salon is read-only: everything can be seen, nothing can be changed, nothing is sent to clients and the AI receptionist stops answering (calls are handled as with the AI switched off). If it is still unpaid on ${day(suspendAt)} the account is suspended.`,
      button: "Fix billing",
      note: "Paying the open invoice puts everything back at once.",
    }),
  suspendSoon: (app: string, to: string, salon: string, link: string, suspendAt: Date) =>
    build("billing:suspend_soon", to, app, link, {
      subject: `${salon}: suspended on ${day(suspendAt)} unless the payment goes through`,
      title: "Your account will be suspended soon",
      intro: `${salon}'s payment is still overdue. On ${day(suspendAt)} the account is suspended: only billing can be opened until it is paid.`,
      button: "Fix billing",
      note: "Your data is kept.",
    }),
  suspended: (app: string, to: string, salon: string, link: string) =>
    build("billing:suspended", to, app, link, {
      subject: `${salon}'s account is suspended`,
      title: "Your account is suspended",
      intro: `${salon}'s payment is overdue, so the account is suspended: only billing can be opened. Paying the open invoice puts everything back at once.`,
      button: "Fix billing",
      note: "Your data is kept.",
    }),
  restored: (app: string, to: string, salon: string, link: string) =>
    build("billing:restored", to, app, link, {
      subject: `${salon} is back: thank you for your payment`,
      title: "Everything is working again",
      intro: `We received ${salon}'s payment. Everything is working again.`,
      button: "Open billing",
      note: "Invoices are in Settings → Billing.",
    }),
};
