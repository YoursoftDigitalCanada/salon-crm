// Phase 18B: the salon sender's live SMTP path (nodemailer) against stand-in servers on this machine, and how its
// errors are worded and classed (sent or not, so the platform can stand in without sending a message twice).
import { createServer, type Server, type Socket } from "node:net";
import type { Redis } from "ioredis";
import { type EmailSenderConfig, formatFrom, isPrivateAddress, SenderError, senderTransport, smtpError } from "../src/modules/mail/sender";

const cfg = (port: number, over: Partial<Extract<EmailSenderConfig, { provider: "smtp" }>> = {}): EmailSenderConfig => ({
  channel: "email",
  provider: "smtp",
  host: "smtp.mailhost.test",
  port,
  security: "starttls",
  user: "u",
  password: "secret-password",
  fromName: "Studio Nova",
  fromEmail: "hello@salon.test",
  replyTo: null,
  ...over,
});
const transport = senderTransport({ fake: false, redis: null as unknown as Redis, fetch: () => Promise.reject(new Error("no network")), resolve: async () => "127.0.0.1" });

/** A stand-in SMTP server: `talk` answers each connection. */
async function server(talk: (s: Socket) => void): Promise<{ port: number; srv: Server }> {
  const srv = createServer(talk);
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { port: (srv.address() as { port: number }).port, srv };
}
const close = (srv: Server) => new Promise((r) => srv.close(r));

describe("live SMTP through nodemailer", () => {
  it("nothing listening: refused, worded with the server and port, not sent", async () => {
    const { port, srv } = await server(() => undefined);
    await close(srv);
    const err = await transport.check(cfg(port)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SenderError);
    expect(err).toMatchObject({ kind: "unreachable", message: `smtp.mailhost.test:${port} refused the connection. Check the port.`, retryable: false });
  });

  it("a server that can't do STARTTLS is refused: the password never goes in clear", async () => {
    const seen: string[] = [];
    const { port, srv } = await server((s) => {
      s.write("220 stand-in ESMTP\r\n");
      s.on("data", (d) => {
        const line = d.toString();
        seen.push(line);
        if (/^EHLO/i.test(line)) s.write("250-stand-in\r\n250 AUTH PLAIN LOGIN\r\n");
        else if (/^QUIT/i.test(line)) s.end("221 bye\r\n");
        else s.write("502 no\r\n");
      });
    });
    const err = await transport.check(cfg(port)).catch((e: unknown) => e);
    await close(srv);
    expect(err).toMatchObject({ kind: "unreachable" });
    expect((err as Error).message).toMatch(/secure connection/);
    expect(seen.join("")).not.toMatch(/AUTH/i);
    expect(seen.join("")).not.toContain("secret-password");
  });

  it("a server that hangs up at once is unreachable; one that refuses at the greeting is a refusal", async () => {
    const a = await server((s) => s.destroy());
    expect(await transport.check(cfg(a.port)).catch((e: unknown) => e)).toMatchObject({ kind: "unreachable" });
    await close(a.srv);
    const b = await server((s) => s.end("554 go away\r\n"));
    const err = await transport.check(cfg(b.port)).catch((e: unknown) => e);
    await close(b.srv);
    expect(err).toBeInstanceOf(SenderError);
    expect((err as Error).message).not.toContain("go away");
  });
});

describe("SMTP errors", () => {
  const at = { host: "smtp.mailhost.test", port: 587 };
  const e = (o: Record<string, unknown>) => Object.assign(new Error("x"), o);
  it("are classed: only a dropped connection after DATA is 'may have arrived'", () => {
    expect(smtpError(e({ code: "EAUTH", responseCode: 535 }), at, false)).toMatchObject({ kind: "auth", delivery: "not_sent" });
    expect(smtpError(e({ code: "EENVELOPE", responseCode: 550, command: "RCPT TO" }), at, false)).toMatchObject({ kind: "recipient", delivery: "not_sent" });
    expect(smtpError(e({ code: "EENVELOPE", responseCode: 553, command: "MAIL FROM" }), at, false)).toMatchObject({ kind: "rejected" });
    // The server answered "no" to the message itself: it wasn't taken, even after DATA.
    expect(smtpError(e({ code: "EMESSAGE", responseCode: 554, command: "DATA" }), at, true)).toMatchObject({ kind: "rejected", delivery: "not_sent" });
    expect(smtpError(e({ code: "ETIMEDOUT" }), at, true)).toMatchObject({ kind: "ambiguous", delivery: "unknown" });
    expect(smtpError(e({ code: "ECONNECTION" }), at, true)).toMatchObject({ kind: "ambiguous" });
    expect(smtpError(e({ code: "ETIMEDOUT" }), at, false)).toMatchObject({ kind: "unreachable", delivery: "not_sent" });
  });
  it("never repeat the server's words (they can echo what was sent)", () => {
    const err = smtpError(e({ code: "EAUTH", responseCode: 535, response: "535 5.7.8 bad secret-password", message: "Invalid login: 535 secret-password" }), at, false);
    expect(err.message).toBe("The mail server refused the user name or password (535).");
  });
});

describe("From header", () => {
  it("quotes the name and drops anything that would break the header", () => {
    expect(formatFrom("Studio Nova", "a@salon.test")).toBe('"Studio Nova" <a@salon.test>');
    expect(formatFrom('Nova"\r\nBcc: x@y.z <z>', "a@salon.test")).toBe('"Nova Bcc: x@y.z z" <a@salon.test>');
    expect(formatFrom("", "a@salon.test")).toBe("a@salon.test");
  });
});

describe("Phase 18 review: one deadline for the whole SMTP send", () => {
  const quick = (deadlineMs: number, resolve: (host: string) => Promise<string> = async () => "127.0.0.1") =>
    senderTransport({ fake: false, redis: null as unknown as Redis, fetch: () => Promise.reject(new Error("no network")), resolve, deadlineMs });
  const mail = { kind: "t", to: "a@example.org", subject: "Hi", html: "<p>hi</p>", text: "hi" };
  // The stand-ins speak plain SMTP (no TLS).
  const plain = (port: number) => cfg(port, { security: "none" as unknown as "tls" });

  it("a name lookup that never answers is given up at the deadline: not sent", async () => {
    const started = Date.now();
    const err = await quick(1000, () => new Promise<string>(() => undefined))
      .send(cfg(25), mail)
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(err).toMatchObject({ kind: "unreachable", delivery: "not_sent" });
  });

  it("a server slow at every step (each under its own timeout, tens of seconds in all) is given up at the deadline, before the message: not sent", async () => {
    const { port, srv } = await server((s) => {
      const later = (line: string) => setTimeout(() => !s.destroyed && s.write(line), 2_500);
      later("220 slow ESMTP\r\n");
      s.on("data", () => later("250 ok\r\n"));
      s.on("error", () => undefined);
    });
    const started = Date.now();
    const err = await quick(1000)
      .send(plain(port), mail)
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(err).toMatchObject({ kind: "unreachable", delivery: "not_sent" });
    await close(srv);
  });

  it("a server that never confirms the message once handed over: given up at the deadline as 'may or may not have arrived'", async () => {
    const { port, srv } = await server((s) => {
      s.write("220 stand-in ESMTP\r\n");
      let data = false;
      s.on("data", (d) => {
        const line = d.toString();
        if (data) return; // the message itself, and then nothing
        if (/^EHLO/i.test(line)) s.write("250-stand-in\r\n250 AUTH PLAIN\r\n");
        else if (/^AUTH/i.test(line)) s.write("235 ok\r\n");
        else if (/^DATA/i.test(line)) {
          data = true;
          s.write("354 go on\r\n");
        } else s.write("250 ok\r\n");
      });
      s.on("error", () => undefined);
    });
    const started = Date.now();
    const err = await quick(1000)
      .send(plain(port), mail)
      .catch((e: unknown) => e);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(err).toBeInstanceOf(SenderError);
    expect(err).toMatchObject({ kind: "ambiguous", delivery: "unknown" });
    await close(srv);
  });
});

describe("Phase 18 review: the SMTP server's address (the same list as the website fetch)", () => {
  it("refuses IPv4 written inside IPv6 (compatible, 6to4, Teredo), the discard prefix, and the IETF and documentation IPv4 ranges", () => {
    for (const ip of [
      "::7f00:1", // IPv4-compatible ::127.0.0.1
      "::808:808", // IPv4-compatible, even of a public address
      "::127.0.0.1",
      "2002:c0a8:101::1", // 6to4 (192.168.1.1)
      "2002:808:808::1", // 6to4 of a public address: refused all the same
      "2001:0:4136:e378:8000:63bf:3fff:fdd2", // Teredo
      "2001::1",
      "100::1", // discard
      "100::ffff:1",
      "192.0.0.8", // IETF protocol assignments
      "192.0.2.10", // TEST-NET-1
      "198.51.100.1",
      "203.0.113.9",
      "::ffff:192.0.2.1",
      "64:ff9b::a00:1", // NAT64 of 10.0.0.1
      "not-an-ip",
    ])
      expect([ip, isPrivateAddress(ip)]).toEqual([ip, true]);
    for (const ip of ["8.8.8.8", "142.250.72.14", "192.0.1.1", "2607:f8b0:4005:80b::200e", "::ffff:8.8.8.8", "64:ff9b::808:808"]) expect([ip, isPrivateAddress(ip)]).toEqual([ip, false]);
  });
});
