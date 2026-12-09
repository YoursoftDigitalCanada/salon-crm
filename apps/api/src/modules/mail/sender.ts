// A salon's own email sender (Phase 18B): its SMTP server (through nodemailer) or its Resend account (Resend's HTTP API,
// as the platform sender uses it). Used by MailService to send as the salon, and by Settings → Channels to check the
// keys when they are saved. Errors carry our own words, never a password, key or the server's full answer.
import { lookup } from "node:dns/promises";
import { ChannelError, type Fetch } from "@salon/channels";
import type { SmtpSecurity } from "@salon/shared";
import type { Redis } from "ioredis";
import { createTransport } from "nodemailer";
import { isPublicAddress } from "../../common/public-address";
import { FAKE_BOX, FAKE_MAIL_DOWN, type FakeCall } from "../channels/fake";
import type { Mail } from "./templates";

/** What is kept (encrypted, channel_accounts.config_enc) for the salon's sender. */
export type EmailSenderConfig = { channel: "email"; fromName: string; fromEmail: string; replyTo: string | null } & (
  | { provider: "smtp"; host: string; port: number; security: SmtpSecurity; user: string; password: string }
  | { provider: "resend"; apiKey: string; domainChecked: boolean }
);

/**
 * Why a send or check failed. `kind`: auth (user/password or key refused), unreachable (no answer, DNS, TLS, the
 * provider down), unverified (Resend: the From domain isn't verified), recipient (the address was refused), rejected
 * (the message was refused), ambiguous (the connection dropped after the message was handed over: it may have arrived).
 * Only `ambiguous` is unknown delivery; every other kind means the message was not taken.
 */
export type SenderErrorKind = "auth" | "unreachable" | "unverified" | "recipient" | "rejected" | "ambiguous";
export class SenderError extends ChannelError {
  constructor(
    message: string,
    readonly kind: SenderErrorKind,
  ) {
    // Never retried automatically: a message that may have arrived must not go twice (the notification log can send
    // it again by hand), and the others fall back to the platform's sender instead.
    super(message, false, kind);
    this.name = "SenderError";
  }
  get delivery(): "not_sent" | "unknown" {
    return this.kind === "ambiguous" ? "unknown" : "not_sent";
  }
}

/** Each step's own limit (connecting, the greeting); the whole send has its deadline too (SMTP_SEND_DEADLINE_MS). */
const TIMEOUT = 8_000;
/** The whole send or check, from the name lookup to the last answer, unless the caller sets another (env SMTP_SEND_DEADLINE_MS). */
export const SMTP_DEADLINE_MS = 20_000;

/** `"Name" <address>`, the name quoted (the schema keeps quotes, angle brackets and line breaks out of it). */
export function formatFrom(name: string, email: string): string {
  const clean = name.replace(/[\p{Cc}"\\<>]/gu, " ").replace(/\s+/g, " ").trim();
  return clean ? `"${clean}" <${email}>` : email;
}

/** The address in "Name <address>" or a bare address. */
export function addressOf(from: string): string {
  return (/<([^<>\s]+)>\s*$/.exec(from)?.[1] ?? from).trim();
}

/** One line: a header value never carries a line break (a template saved before the schema refused them). */
export const oneLine = (s: string) => s.replace(/[\r\n]+/g, " ").trim();

/* ---------------------------------------------------------------- SMTP */

/**
 * Not an address a server on the internet has: loopback, private, link-local, CGNAT, multicast, reserved and
 * documentation ranges, and their IPv6 forms (IPv4-mapped and NAT64 judged by their IPv4 part; IPv4-compatible, 6to4
 * and Teredo refused). The same list as the knowledge base's website fetch (common/public-address.ts).
 */
export const isPrivateAddress = (ip: string): boolean => !isPublicAddress(ip);

/**
 * The server's address, looked up once and checked: a name that leads to this machine or a private network is refused
 * (no reaching inside our network through a salon's settings). The connection then goes to that address, with the
 * name kept for the TLS certificate check, so the name can't be pointed elsewhere between the check and the connection.
 */
async function publicAddress(host: string): Promise<string> {
  let found: { address: string }[];
  try {
    found = await lookup(host, { all: true, verbatim: true });
  } catch {
    throw new SenderError(`Couldn't find the server ${host}. Check its name.`, "unreachable");
  }
  if (!found.length || found.some((a) => isPrivateAddress(a.address))) throw new SenderError(`${host} isn't a server on the internet.`, "unreachable");
  return found[0]!.address;
}

type NodemailerError = Error & { code?: string; originalCode?: string; responseCode?: number; command?: string };

/** Our words for nodemailer's error codes; the server's own answer only as its number. */
export function smtpError(err: unknown, cfg: { host: string; port: number }, dataSent: boolean): SenderError {
  if (err instanceof SenderError) return err;
  const e = err as NodemailerError;
  const code = e?.code ?? "";
  const reply = e?.responseCode ? ` (${e.responseCode})` : "";
  const where = `${cfg.host}:${cfg.port}`;
  if (code === "EAUTH" || code === "ENOAUTH") return new SenderError(`The mail server refused the user name or password${reply}.`, "auth");
  if (code === "EENVELOPE") {
    if (/^RCPT/i.test(e.command ?? "")) return new SenderError(`The mail server refused the recipient's address${reply}.`, "recipient");
    return new SenderError(`The mail server refused to send from this address${reply}. Check that the account may send as it.`, "rejected");
  }
  // Before the message: STARTTLS refused or the TLS handshake failed (the password was never sent).
  if (!dataSent && (code === "ETLS" || code === "EREQUIRETLS")) return new SenderError(`Couldn't set up a secure connection with ${where}. Check the security setting and port.`, "unreachable");
  // The server answered "no": the message wasn't taken.
  if (e?.responseCode) return new SenderError(`The mail server refused the message${reply}.`, "rejected");
  // No answer from the server after the message was handed over: it may have been sent.
  if (dataSent) return new SenderError(`The connection to ${where} dropped while sending; the message may or may not have arrived.`, "ambiguous");
  if (code === "EDNS") return new SenderError(`Couldn't find the server ${cfg.host}. Check its name.`, "unreachable");
  if (code === "ETIMEDOUT") return new SenderError(`${where} didn't answer in time. Check the server name, port and security setting.`, "unreachable");
  if (e?.originalCode === "ECONNREFUSED") return new SenderError(`${where} refused the connection. Check the port.`, "unreachable");
  return new SenderError(`Couldn't talk to the mail server at ${where}. Check the server name, port and security setting.`, "unreachable");
}

type Smtp = Extract<EmailSenderConfig, { provider: "smtp" }>;

/**
 * Connect, sign in and (with a mail) send it; without one, sign in and quit (the check when saving). Each step has its
 * own timeout, and the whole of it (the name lookup included, which has none of its own) `deadlineMs`: past it the
 * connection is closed and the send given up, as not sent before DATA went, else as "may or may not have arrived".
 */
async function liveSmtp(cfg: Smtp, mail: Mail | null, resolve: (host: string) => Promise<string> = publicAddress, deadlineMs = SMTP_DEADLINE_MS): Promise<void> {
  // nodemailer tells the logger every SMTP command it sends: once DATA has gone, a dropped connection leaves the
  // message's fate unknown. The logger sees nothing else and writes nothing (its AUTH lines are masked anyway).
  let dataSent = false;
  let over = false;
  let t: ReturnType<typeof createTransport> | null = null;
  const quiet = () => undefined;
  const logger = {
    debug: (entry: { tnx?: string } | undefined, msg?: unknown) => {
      if (entry?.tnx === "client" && /^DATA\b/i.test(String(msg ?? ""))) dataSent = true;
    },
    trace: quiet,
    info: quiet,
    warn: quiet,
    error: quiet,
    fatal: quiet,
  };
  const where = `${cfg.host}:${cfg.port}`;
  const work = (async () => {
    const ip = await resolve(cfg.host);
    if (over) return;
    t = createTransport({
      host: ip,
      port: cfg.port,
      secure: cfg.security === "tls",
      requireTLS: cfg.security === "starttls",
      servername: cfg.host,
      tls: { servername: cfg.host, minVersion: "TLSv1.2" },
      auth: { user: cfg.user, pass: cfg.password },
      connectionTimeout: TIMEOUT,
      greetingTimeout: TIMEOUT,
      socketTimeout: 12_000,
      dnsTimeout: 5_000,
      logger,
      transactionLog: true,
      disableFileAccess: true,
      disableUrlAccess: true,
    });
    if (!mail) await t.verify();
    else
      await t.sendMail({
        from: { name: cfg.fromName, address: cfg.fromEmail },
        to: mail.to,
        ...(cfg.replyTo ? { replyTo: cfg.replyTo } : {}),
        subject: oneLine(mail.subject),
        html: mail.html,
        text: mail.text,
        attachments: mail.attachments?.map((a) => ({ filename: a.filename, content: a.content, encoding: "base64" })),
      });
  })();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      over = true;
      reject(
        dataSent
          ? new SenderError(`${where} took too long to confirm the message; it may or may not have arrived.`, "ambiguous")
          : new SenderError(`${where} didn't answer in time. Check the server name, port and security setting.`, "unreachable"),
      );
    }, deadlineMs);
  });
  // Given up at the deadline: what the abandoned send does after that is of no interest.
  work.catch(() => undefined);
  try {
    await Promise.race([work, deadline]);
  } catch (err) {
    throw smtpError(err, cfg, dataSent);
  } finally {
    clearTimeout(timer);
    (t as ReturnType<typeof createTransport> | null)?.close();
  }
}

/**
 * CHANNELS_MODE=fake: the SMTP server, without the network. A server name starting "refused." refuses the connection,
 * one ending ".invalid" doesn't exist, a password starting "rejected" is refused; an address marked down
 * (FAKE_MAIL_DOWN) fails its sends that way. Sends are kept in the stand-in's outbox (GET /dev/channels).
 */
async function fakeSmtp(redis: Redis, cfg: Smtp, mail: Mail | null): Promise<void> {
  const where = { host: cfg.host, port: cfg.port };
  if (cfg.host.endsWith(".invalid")) throw smtpError(Object.assign(new Error("getaddrinfo ENOTFOUND"), { code: "EDNS" }), where, false);
  if (cfg.host.startsWith("refused.")) throw smtpError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ESOCKET", originalCode: "ECONNREFUSED" }), where, false);
  if (cfg.password.startsWith("rejected")) throw smtpError(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 }), where, false);
  if (!mail) return;
  const down = await redis.get(FAKE_MAIL_DOWN + cfg.fromEmail);
  if (down === "auth") throw smtpError(Object.assign(new Error("Invalid login"), { code: "EAUTH", responseCode: 535 }), where, false);
  if (down === "unreachable") throw smtpError(Object.assign(new Error("connect ECONNREFUSED"), { code: "ESOCKET", originalCode: "ECONNREFUSED" }), where, false);
  if (down === "ambiguous") throw smtpError(Object.assign(new Error("Connection closed"), { code: "ECONNECTION" }), where, true);
  const call: Omit<FakeCall, "at"> = {
    provider: "smtp",
    method: "send",
    account: cfg.fromEmail,
    body: { host: cfg.host, port: cfg.port, security: cfg.security, from: formatFrom(cfg.fromName, cfg.fromEmail), to: mail.to, replyTo: cfg.replyTo, subject: oneLine(mail.subject), attachments: (mail.attachments ?? []).map((a) => ({ filename: a.filename, size: Buffer.byteLength(a.content, "base64") })) },
  };
  await redis.multi().lpush(FAKE_BOX, JSON.stringify({ ...call, at: new Date().toISOString() })).ltrim(FAKE_BOX, 0, 499).exec();
}

/* ---------------------------------------------------------------- Resend */

type ResendCfg = Extract<EmailSenderConfig, { provider: "resend" }>;
const RESEND = "https://api.resend.com";

/** Resend's error body: { statusCode, message, name }. */
async function resendError(res: { status: number; text(): Promise<string> }): Promise<{ name: string; message: string }> {
  try {
    const b = JSON.parse(await res.text()) as { name?: unknown; message?: unknown };
    return { name: typeof b.name === "string" ? b.name : "", message: typeof b.message === "string" ? b.message.slice(0, 200) : "" };
  } catch {
    return { name: "", message: "" };
  }
}

function resendFailure(status: number, e: { name: string; message: string }): SenderError {
  if (status === 401 || (status === 400 && /api key/i.test(e.message)) || e.name === "suspended_api_key" || (status === 403 && e.name === "restricted_api_key"))
    return new SenderError("Resend didn't accept this API key. Check it and try again.", "auth");
  if (status === 403 && /domain/i.test(e.message)) return new SenderError("Resend hasn't verified the From address's domain yet. Verify it in Resend → Domains.", "unverified");
  if (status === 403 && /own (email )?address|testing/i.test(e.message)) return new SenderError("Resend only sends to your own address until a domain is verified. Verify it in Resend → Domains.", "unverified");
  if (status === 429) return new SenderError("Resend refused: the account's sending limit is reached.", "rejected");
  if (status >= 500) return new SenderError("Resend didn't answer. Try again in a minute.", "unreachable");
  return new SenderError(`Resend refused the message (${status}${e.name ? ` ${e.name}` : ""}).`, "rejected");
}

/** POST /emails (Resend's API reference): the salon's From, its Reply-To, the files as base64. */
async function resendSend(f: Fetch, cfg: ResendCfg, mail: Mail, idempotencyKey?: string): Promise<void> {
  let res: Awaited<ReturnType<Fetch>>;
  try {
    res = await f(`${RESEND}/emails`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${cfg.apiKey}`,
        "content-type": "application/json",
        // Resend keeps the key 24 hours: the same message sent again by hand isn't sent twice.
        ...(idempotencyKey ? { "idempotency-key": idempotencyKey.slice(0, 256) } : {}),
      },
      body: JSON.stringify({
        from: formatFrom(cfg.fromName, cfg.fromEmail),
        to: [mail.to],
        subject: oneLine(mail.subject),
        html: mail.html,
        text: mail.text,
        ...(cfg.replyTo ? { reply_to: cfg.replyTo } : {}),
        ...(mail.attachments?.length ? { attachments: mail.attachments.map((a) => ({ filename: a.filename, content: a.content })) } : {}),
      }),
    });
  } catch {
    // Sent, and no answer: Resend may have taken it.
    throw new SenderError("Resend didn't answer while sending; the message may or may not have arrived.", "ambiguous");
  }
  if (!res.ok) throw resendFailure(res.status, await resendError(res));
}

/**
 * The check when saving: GET /domains with the key, and the From address's domain among the verified ones. A
 * sending-only key can't list domains (Resend answers restricted_api_key), which still proves the key is real: it is
 * accepted, and the domain is checked by the test email instead.
 */
async function resendCheck(f: Fetch, cfg: Omit<ResendCfg, "domainChecked">): Promise<{ domainChecked: boolean }> {
  let res: Awaited<ReturnType<Fetch>>;
  try {
    res = await f(`${RESEND}/domains`, { method: "GET", headers: { authorization: `Bearer ${cfg.apiKey}` } });
  } catch {
    throw new SenderError("Resend didn't answer. Try again in a minute.", "unreachable");
  }
  if (!res.ok) {
    const e = await resendError(res);
    if (res.status === 401 && e.name === "restricted_api_key") return { domainChecked: false };
    throw resendFailure(res.status, e);
  }
  let domains: { name?: unknown; status?: unknown }[] = [];
  try {
    const b = JSON.parse(await res.text()) as { data?: unknown };
    if (Array.isArray(b.data)) domains = b.data as typeof domains;
  } catch {
    throw new SenderError("Resend gave an answer we couldn't read. Try again in a minute.", "unreachable");
  }
  const domain = cfg.fromEmail.split("@")[1]!.toLowerCase();
  const d = domains.find((x) => typeof x.name === "string" && x.name.toLowerCase() === domain);
  if (!d) throw new SenderError(`${domain} isn't one of the domains in this Resend account. Add and verify it in Resend → Domains.`, "unverified");
  if (d.status !== "verified") throw new SenderError(`Resend hasn't verified ${domain} yet (${String(d.status)}). Finish its DNS records in Resend → Domains.`, "unverified");
  return { domainChecked: true };
}

/* ---------------------------------------------------------------- the two together */

export interface SenderTransport {
  /** Checks the keys (SMTP: connect, sign in, quit; Resend: the domains). Throws SenderError. */
  check(cfg: EmailSenderConfig): Promise<EmailSenderConfig>;
  /** Sends one mail as the salon. Throws SenderError. */
  send(cfg: EmailSenderConfig, mail: Mail, idempotencyKey?: string): Promise<void>;
}

/**
 * `resolve` (tests only) replaces the public-address lookup, to reach a stand-in server on this machine. `deadlineMs`:
 * the most one SMTP send or check may take in all (SMTP_DEADLINE_MS by default).
 */
export function senderTransport(o: { fake: boolean; redis: Redis; fetch: Fetch; resolve?: (host: string) => Promise<string>; deadlineMs?: number }): SenderTransport {
  const smtp = (cfg: Smtp, mail: Mail | null) => (o.fake ? fakeSmtp(o.redis, cfg, mail) : liveSmtp(cfg, mail, o.resolve, o.deadlineMs));
  return {
    async check(cfg) {
      if (cfg.provider === "smtp") {
        await smtp(cfg, null);
        return cfg;
      }
      return { ...cfg, ...(await resendCheck(o.fetch, cfg)) };
    },
    async send(cfg, mail, idempotencyKey) {
      if (cfg.provider === "smtp") return smtp(cfg, mail);
      return resendSend(o.fetch, cfg, mail, idempotencyKey);
    },
  };
}
