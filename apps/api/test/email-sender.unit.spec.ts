// Phase 18B: the salon sender's live SMTP path (nodemailer) against stand-in servers on this machine, and how its
// errors are worded and classed (sent or not, so the platform can stand in without sending a message twice).
import { createServer, type Server, type Socket } from "node:net";
import type { Redis } from "ioredis";
import { type EmailSenderConfig, formatFrom, SenderError, senderTransport, smtpError } from "../src/modules/mail/sender";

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
