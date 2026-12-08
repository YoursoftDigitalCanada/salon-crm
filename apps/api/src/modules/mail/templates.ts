// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Machine-readable kind + link, kept with captured mail for tests and the dev mailbox. */
  kind: string;
  link?: string;
  /** Files sent with the mail (a receipt PDF), base64. */
  attachments?: { filename: string; content: string }[];
}

const esc = (s: string) =>
  s.replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!,
  );

/** Pronto's `info()` table (lib/email.ts): label and value rows. */
function info(rows: [string, string][]): string {
  if (!rows.length) return "";
  const cells = rows
    .map(
      ([label, value]) => `
    <tr>
      <td style="padding:8px 12px;font-size:14px;color:#6b7280;width:140px;border-bottom:1px solid #f3f4f6;">${esc(label)}</td>
      <td style="padding:8px 12px;font-size:14px;color:#111827;font-weight:500;border-bottom:1px solid #f3f4f6;">${esc(value)}</td>
    </tr>`,
    )
    .join("");
  return `<table width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 24px;border:1px solid #e5e7eb;border-radius:8px;overflow:hidden;">${cells}</table>`;
}

interface Body {
  subject: string;
  title: string;
  intro: string;
  button: string;
  note: string;
  /** Detail rows under the intro (a booking's service, date, time…). */
  rows?: [string, string][];
  /** A second, plain link under the button ("Add to Google Calendar"). */
  extra?: { label: string; href: string };
}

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
              ${info(o.rows ?? [])}
              <a href="${esc(o.link)}"
                 style="display:inline-block;padding:12px 24px;background:#2563eb;color:#fff;border-radius:8px;font-size:14px;font-weight:600;text-decoration:none;">
                ${esc(o.button)}
              </a>
              ${o.extra ? `<p style="margin:16px 0 0;font-size:14px;"><a href="${esc(o.extra.href)}" style="color:#2563eb;">${esc(o.extra.label)}</a></p>` : ""}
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
  const rows = (t.rows ?? []).map(([k, v]) => `${k}: ${v}\n`).join("");
  const extra = t.extra ? `${t.extra.label}: ${t.extra.href}\n\n` : "";
  return {
    to,
    kind,
    link,
    subject: t.subject,
    html: layout({ app, link, ...t }),
    text: `${t.title}\n\n${t.intro}\n\n${rows ? `${rows}\n` : ""}${t.button}: ${link}\n\n${extra}${t.note}\n`,
  };
}

/** A message written elsewhere (a notification's text): its lines as paragraphs, and a button when it has a link. */
/** `pixel`: a campaign email's open pixel (review log #47), an image the reader's mail app loads. */
function message(kind: string, to: string, app: string, subject: string, body: string, link?: string | null, pixel?: string | null): Mail {
  const paras = body
    .split(/\n{2,}/)
    .map((p) => `<p style="margin:0 0 16px;font-size:15px;color:#111827;line-height:1.6;">${esc(p).replace(/\n/g, "<br />")}</p>`)
    .join("");
  const button = link
    ? `<p style="margin:8px 0 0;"><a href="${esc(link)}" style="display:inline-block;background:#6c63f0;color:#ffffff;text-decoration:none;font-weight:600;font-size:14px;padding:12px 22px;border-radius:8px;">Open</a></p>`
    : "";
  const html = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><meta name="viewport" content="width=device-width, initial-scale=1.0" /><title>${esc(subject)}</title></head>
<body style="margin:0;padding:0;background:#f9fafb;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#f9fafb;padding:40px 16px;"><tr><td align="center">
    <table width="560" cellpadding="0" cellspacing="0" style="background:#ffffff;border-radius:12px;border:1px solid #e5e7eb;"><tr><td style="padding:32px;">${paras}${button}</td></tr></table>
    <p style="margin:16px 0 0;font-size:12px;color:#9ca3af;">${esc(app)}</p>
  </td></tr></table>${pixel ? `\n  <img src="${esc(pixel)}" width="1" height="1" alt="" style="display:block;border:0;width:1px;height:1px;" />` : ""}
</body>
</html>`;
  return { to, kind, link: link ?? undefined, subject, html, text: `${body}\n${link ? `\n${link}\n` : ""}` };
}

export const mails = {
  /** A notification's own text (notification log, PLAN.md review log #41). */
  message,
  verifyEmail: (app: string, to: string, name: string, link: string) =>
    build("verify_email", to, app, link, {
      subject: `Confirm your email for ${app}`,
      title: "Confirm your email",
      intro: `Hi ${name}, thanks for signing up. Click the button below to confirm your email address.`,
      button: "Confirm email",
      note: "If you didn't create an account, you can ignore this email. The link expires in 24 hours.",
    }),
  resetPassword: (app: string, to: string, link: string) =>
    build("reset_password", to, app, link, {
      subject: `Reset your ${app} password`,
      title: "Reset your password",
      intro:
        "We received a request to reset your password. Click the button below to choose a new one.",
      button: "Reset password",
      note: "If you didn't request this, you can safely ignore this email — your password will not be changed. The link expires in 1 hour.",
    }),
  invitation: (
    app: string,
    to: string,
    salon: string,
    inviter: string,
    role: string,
    link: string,
  ) =>
    build("invitation", to, app, link, {
      subject: `${inviter} invited you to ${salon}`,
      title: `Join ${salon}`,
      intro: `${inviter} invited you to join ${salon} on ${app} as ${role}.`,
      button: "Accept invitation",
      note: "If you weren't expecting this, you can ignore this email. The invitation expires in 7 days.",
    }),
  /**
   * Pronto's `sendBookingConfirmation`: "Booking confirmed!", the service, date, time, stylist and address, an "Add to
   * Google Calendar" link; ours also carries the manage link (cancel or change online), and says so when the salon
   * still has to confirm.
   */
  bookingConfirmation: (
    salon: string,
    to: string,
    b: {
      firstName: string;
      serviceName: string;
      date: string;
      time: string;
      staffName?: string | null;
      address?: string | null;
      ref: string;
      pending: boolean;
      manageUrl: string;
      calendarUrl: string;
      /** A deposit is due online: the booking is held until `by`, then released. */
      deposit?: { amount: string; by: string } | null;
    },
  ) =>
    build("booking_confirmation", to, salon, b.manageUrl, {
      subject: b.deposit
        ? `Pay your deposit to keep your booking — ${b.serviceName} at ${b.time}`
        : b.pending
          ? `Booking request — ${b.serviceName} at ${b.time}`
          : `Booking confirmed — ${b.serviceName} at ${b.time}`,
      title: b.deposit ? "Pay your deposit" : b.pending ? "Booking received" : "Booking confirmed!",
      intro: b.deposit
        ? `Hi ${b.firstName}, we're holding this time for you. Pay the ${b.deposit.amount} deposit by ${b.deposit.by} to keep it; after that the time is released.`
        : b.pending
          ? `Hi ${b.firstName}, we've got your booking. ${salon} will confirm it shortly.`
          : `Hi ${b.firstName}, your appointment is confirmed.`,
      rows: [
        ["Service", b.serviceName],
        ["Date", b.date],
        ["Time", b.time],
        ...(b.staffName ? [["Stylist", b.staffName] as [string, string]] : []),
        ...(b.address ? [["Address", b.address] as [string, string]] : []),
        ["Booking", b.ref],
        ...(b.deposit ? [["Deposit due", b.deposit.amount] as [string, string]] : []),
      ],
      button: b.deposit ? "Pay deposit" : "Manage booking",
      extra: { label: "Add to Google Calendar", href: b.calendarUrl },
      note: "See you soon! Use the button to cancel or change your booking online. Keep this email: the link is your access.",
    }),
  /** The client's receipt for a booking deposit paid online. */
  depositReceived: (
    salon: string,
    to: string,
    b: {
      firstName: string;
      amount: string;
      serviceName: string;
      date: string;
      time: string;
      ref: string;
      salonUrl: string;
    },
  ) =>
    build("deposit_received", to, salon, b.salonUrl, {
      subject: `Deposit received — ${b.serviceName} on ${b.date}`,
      title: "Deposit received",
      intro: `Hi ${b.firstName}, thank you: we've received your ${b.amount} deposit. It comes off the price of your visit.`,
      rows: [
        ["Service", b.serviceName],
        ["Date", b.date],
        ["Time", b.time],
        ["Booking", b.ref],
        ["Paid", b.amount],
      ],
      button: `Visit ${salon}`,
      note: "Keep this email as your receipt. To change your booking, use the link in your booking email.",
    }),
  /** The post-visit review request (PLAN.md §D, §11 "completed + 2h"): one button to the stars. */
  reviewRequest: (
    salon: string,
    to: string,
    b: { firstName: string; services: string; date: string; link: string },
  ) =>
    build("review_request", to, salon, b.link, {
      subject: `How was your visit to ${salon}?`,
      title: "How was your visit?",
      intro: `Hi ${b.firstName}, thank you for coming in on ${b.date} for ${b.services}. Would you tell us how it went? It takes a few seconds.`,
      button: "Rate your visit",
      note: "Your answer goes to the salon. You can choose whether it's shown on their page.",
    }),
  /** The receipt of a sale, its PDF attached (PLAN.md §2G "Receipts … email"). */
  receipt: (
    salon: string,
    to: string,
    b: {
      name: string | null;
      invoiceNo: string | null;
      date: string;
      total: string;
      link: string;
      pdf: { filename: string; content: string };
    },
  ) => ({
    ...build("receipt", to, salon, b.link, {
      subject: b.invoiceNo
        ? `Your receipt from ${salon} (${b.invoiceNo})`
        : `Your bill from ${salon}`,
      title: b.invoiceNo ? "Your receipt" : "Your bill",
      intro: `${b.name ? `Hi ${b.name}, thank` : "Thank"} you for visiting ${salon}. Your ${b.invoiceNo ? "receipt" : "bill"} is attached.`,
      rows: [
        ...(b.invoiceNo ? ([["Invoice", b.invoiceNo]] as [string, string][]) : []),
        ["Date", b.date],
        ["Total", b.total],
      ],
      button: b.invoiceNo ? "View receipt" : "View bill",
      note: "Keep it for your records. For any question about it, please contact the salon.",
    }),
    attachments: [b.pdf],
  }),
  /** Products that went low (PLAN.md §2H "Low-stock alerts"): to the salon's owners and managers, one mail per batch. */
  lowStock: (
    app: string,
    to: string,
    b: {
      name: string;
      salon: string;
      items: { product: string; left: string; branch: string }[];
      link: string;
    },
  ) =>
    build("low_stock", to, app, b.link, {
      subject:
        b.items.length === 1
          ? `${b.items[0]!.product} is running low at ${b.salon}`
          : `${b.items.length} products are running low at ${b.salon}`,
      title: "Running low",
      intro: `Hi ${b.name}, ${b.items.length === 1 ? "this product is" : "these products are"} at or below the level you set for ${b.salon}.`,
      rows: b.items.map((i) => [i.product, `${i.left} left at ${i.branch}`] as [string, string]),
      button: "Order more",
      note: "You get this because you manage stock for the salon. Change a product's low-stock level on its page in Inventory; 0 turns its alert off.",
    }),
};

/** Pronto's `formatEmailDate`: "Tuesday, 8 December" style, in the salon's zone. */
export const emailDate = (iso: string, timezone: string) =>
  new Date(iso).toLocaleDateString("en-US", {
    weekday: "long",
    day: "numeric",
    month: "long",
    timeZone: timezone,
  });

/** Pronto's `formatEmailTime`: 24-hour "14:30", in the salon's zone. */
export const emailTime = (iso: string, timezone: string) =>
  new Date(iso).toLocaleTimeString("en-US", {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
    timeZone: timezone,
  });

/**
 * "CA$12.00", "₹500.00": an amount in the salon's currency for emails and messages. A message in French for a CAD salon
 * reads as in Quebec, "12,00 $" (Phase 17, owner's decision): Intl's fr-CA form, whose space before "$" is a no-break
 * space (U+00A0), kept so the amount never wraps away from its sign. Every other language and currency stays en-US.
 */
export const emailMoney = (amount: string | number, currency: string, locale?: string | null) =>
  new Intl.NumberFormat(currency === "CAD" && /^fr\b/i.test(locale ?? "") ? "fr-CA" : "en-US", { style: "currency", currency }).format(Number(amount));
