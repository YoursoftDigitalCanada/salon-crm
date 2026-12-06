// Portions adapted from Pronto (MIT), see THIRD_PARTY_NOTICES.md

export interface Mail {
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Machine-readable kind + link, kept with captured mail for tests and the dev mailbox. */
  kind: string;
  link?: string;
}

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);

function layout(o: { app: string; title: string; intro: string; button: string; link: string; note: string }): string {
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

function build(kind: string, to: string, app: string, link: string, t: { subject: string; title: string; intro: string; button: string; note: string }): Mail {
  return {
    to,
    kind,
    link,
    subject: t.subject,
    html: layout({ app, link, ...t }),
    text: `${t.title}\n\n${t.intro}\n\n${t.button}: ${link}\n\n${t.note}\n`,
  };
}

export const mails = {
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
      intro: "We received a request to reset your password. Click the button below to choose a new one.",
      button: "Reset password",
      note: "If you didn't request this, you can safely ignore this email — your password will not be changed. The link expires in 1 hour.",
    }),
  invitation: (app: string, to: string, salon: string, inviter: string, role: string, link: string) =>
    build("invitation", to, app, link, {
      subject: `${inviter} invited you to ${salon}`,
      title: `Join ${salon}`,
      intro: `${inviter} invited you to join ${salon} on ${app} as ${role}.`,
      button: "Accept invitation",
      note: "If you weren't expecting this, you can ignore this email. The invitation expires in 7 days.",
    }),
};
