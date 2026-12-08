// Channel adapters (Phase 10): Twilio SMS, Telegram and Viber against a fake fetch (no network in tests).
import { createHmac } from "node:crypto";
import {
  ChannelError,
  type Fetch,
  parseTelegramUpdate,
  parseViberCallback,
  telegramBotInfo,
  telegramEscape,
  telegramSend,
  telegramSetWebhook,
  telegramWebhookSecret,
  msg91Mobile,
  msg91SendSms,
  twilioSendSms,
  twilioSignature,
  twilioStatus,
  twilioFindCalls,
  twilioStartCall,
  twilioUpdateCall,
  UNREACHABLE,
  verifyTelegramWebhook,
  verifyTwilioSignature,
  verifyViberSignature,
  viberBotInfo,
  viberSend,
} from "../src";

type Call = { url: string; init: Parameters<Fetch>[1] };
function fake(...answers: (readonly [number, unknown] | Error)[]) {
  const calls: Call[] = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const a = answers.shift();
    if (!a) throw new Error("no answer left");
    if (a instanceof Error) throw a;
    return { ok: a[0] < 400, status: a[0], text: async () => (typeof a[1] === "string" ? a[1] : JSON.stringify(a[1])) };
  };
  return { f, calls };
}
const fails = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    expect(e).toBeInstanceOf(ChannelError);
    return e as ChannelError;
  }
  throw new Error("did not fail");
};

describe("Twilio SMS", () => {
  const acct = { accountSid: "AC123", authToken: "tok", from: "+15005550006" };
  it("sends a form with basic auth and returns the SID", async () => {
    const { f, calls } = fake([201, { sid: "SM1", status: "queued" }]);
    expect(await twilioSendSms(f, acct, { to: "+14165550100", body: "Hi & bye", statusCallback: "https://x/cb" })).toEqual({ providerId: "SM1", status: "queued" });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Messages.json");
    expect(calls[0]!.init!.headers!.authorization).toBe(`Basic ${Buffer.from("AC123:tok").toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init!.body!))).toEqual({ To: "+14165550100", From: "+15005550006", Body: "Hi & bye", StatusCallback: "https://x/cb" });
  });
  it("a Messaging Service sends as MessagingServiceSid", async () => {
    const { f, calls } = fake([201, { sid: "SM2" }]);
    await twilioSendSms(f, { ...acct, from: "MG9" }, { to: "+14165550100", body: "x" });
    expect(new URLSearchParams(calls[0]!.init!.body!).get("MessagingServiceSid")).toBe("MG9");
  });
  it("a bad number isn't retried; a 5xx, 429 or no answer is", async () => {
    let e = await fails(twilioSendSms(fake([400, { code: 21211, message: "Invalid 'To' Phone Number" }]).f, acct, { to: "+1", body: "x" }));
    expect(e).toMatchObject({ message: "Invalid 'To' Phone Number (Twilio 21211)", retryable: false, code: "21211" });
    e = await fails(twilioSendSms(fake([503, "down"]).f, acct, { to: "+1", body: "x" }));
    expect(e).toMatchObject({ message: "Twilio answered 503", retryable: true });
    expect((await fails(twilioSendSms(fake([429, {}]).f, acct, { to: "+1", body: "x" }))).retryable).toBe(true);
    expect((await fails(twilioSendSms(fake(new Error("ECONNRESET")).f, acct, { to: "+1", body: "x" }))).message).toBe("Twilio could not be reached: ECONNRESET");
  });
  it("changes a live call with new TwiML (the voice service's transfer), and reports Twilio's error", async () => {
    const { f, calls } = fake([200, { sid: "CA9", status: "in-progress" }]);
    await twilioUpdateCall(f, acct, "CA9", "<Response><Dial>+15145550000</Dial></Response>");
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Calls/CA9.json");
    expect(calls[0]!.init!.headers!.authorization).toBe(`Basic ${Buffer.from("AC123:tok").toString("base64")}`);
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init!.body!))).toEqual({ Twiml: "<Response><Dial>+15145550000</Dial></Response>" });
    const e = await fails(twilioUpdateCall(fake([400, { code: 21220, message: "Call is not in-progress" }]).f, acct, "CA9", "<Response/>"));
    expect(e).toMatchObject({ message: "Call is not in-progress (Twilio 21220)", retryable: false });
  });
  it("places a call as the agent's startOutboundCall did: answered-call TwiML URL, status callback events, machine detection", async () => {
    const { f, calls } = fake([201, { sid: "CA77", status: "queued" }]);
    const r = await twilioStartCall(f, acct, { to: "+14165550100", from: "+15145550190", url: "https://v/out?c=1", statusCallback: "https://v/st?c=1", machineDetection: "Enable", machineDetectionTimeout: 3 });
    expect(r).toEqual({ sid: "CA77", status: "queued" });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Calls.json");
    expect(Object.fromEntries(new URLSearchParams(calls[0]!.init!.body!))).toEqual({
      To: "+14165550100",
      From: "+15145550190",
      Url: "https://v/out?c=1",
      Method: "POST",
      StatusCallback: "https://v/st?c=1",
      StatusCallbackMethod: "POST",
      StatusCallbackEvent: "initiated ringing answered completed",
      MachineDetection: "Enable",
      MachineDetectionTimeout: "3",
    });
    const { f: g, calls: c2 } = fake([201, { sid: "CA78" }]);
    await twilioStartCall(g, acct, { to: "+1", from: "+2", url: "u", statusCallback: "s" });
    expect(new URLSearchParams(c2[0]!.init!.body!).has("MachineDetection")).toBe(false);
    expect(await fails(twilioStartCall(fake([400, { code: 21215, message: "Geo permission" }]).f, acct, { to: "+1", from: "+2", url: "u", statusCallback: "s" }))).toMatchObject({ retryable: false, code: "21215" });
    expect((await fails(twilioStartCall(fake([503, "x"]).f, acct, { to: "+1", from: "+2", url: "u", statusCallback: "s" }))).retryable).toBe(true);
  });
  it("gives up on a call update Twilio doesn't answer", async () => {
    const hangs: Fetch = (_url, init) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new Error("timed out"))));
    const e = await fails(twilioUpdateCall(hangs, acct, "CA9", "<Response/>", "https://api.twilio.com", 30));
    expect(e.message).toBe("Twilio could not be reached: timed out");
  });
  it("a call: 502 / 504 and a body that never fully arrives are unreachable (outcome unknown); other 5xx stay retryable (final changes 1-2)", async () => {
    const c = { to: "+1", from: "+2", url: "u", statusCallback: "s" };
    for (const code of [502, 504]) expect(await fails(twilioStartCall(fake([code, "Bad Gateway"]).f, acct, c))).toMatchObject({ retryable: true, code: UNREACHABLE });
    for (const code of [500, 503]) {
      const e = await fails(twilioStartCall(fake([code, "x"]).f, acct, c));
      expect([code, e.retryable, e.code]).toEqual([code, true, undefined]);
    }
    const halfBody: Fetch = async () => ({ ok: true, status: 201, text: async () => Promise.reject(new Error("body timed out")) });
    expect(await fails(twilioStartCall(halfBody, acct, c))).toMatchObject({ retryable: true, code: UNREACHABLE, message: "Twilio could not be reached: body timed out" });
    expect(await fails(twilioStartCall(fake(new TypeError("fetch failed")).f, acct, c))).toMatchObject({ code: UNREACHABLE });
  });
  it("machine detection with no timeout given sends Twilio's default, 30 s (final change 7)", async () => {
    const { f, calls } = fake([201, { sid: "CA79" }]);
    await twilioStartCall(f, acct, { to: "+1", from: "+2", url: "u", statusCallback: "s", machineDetection: "DetectMessageEnd" });
    expect(new URLSearchParams(calls[0]!.init!.body!).get("MachineDetectionTimeout")).toBe("30");
  });
  it("finds the calls to a number from ours since a time: To, From, StartTime>= (a UTC date); newest first, older ones left out (final change 3)", async () => {
    const since = new Date("2026-12-08T06:30:00Z");
    const rfc = (iso: string) => new Date(iso).toUTCString();
    const { f, calls } = fake([
      200,
      {
        calls: [
          { sid: "CAold", status: "completed", duration: "40", answered_by: null, date_created: rfc("2026-12-08T05:00:00Z"), start_time: rfc("2026-12-08T05:00:00Z") },
          { sid: "CA1", status: "completed", duration: "12", answered_by: "human", date_created: rfc("2026-12-08T06:30:02Z"), start_time: rfc("2026-12-08T06:30:05Z") },
          { sid: "CA2", status: "in-progress", duration: null, answered_by: null, date_created: rfc("2026-12-08T06:40:00Z"), start_time: null },
        ],
        page: 0,
        page_size: 20,
      },
    ]);
    const r = await twilioFindCalls(f, acct, { to: "+14165550100", from: "+15145550190", since });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/Calls.json?To=%2B14165550100&From=%2B15145550190&StartTime%3E=2026-12-08&PageSize=20");
    expect(calls[0]!.init).toMatchObject({ method: "GET", headers: { authorization: `Basic ${Buffer.from("AC123:tok").toString("base64")}` } });
    expect(r).toEqual([
      { sid: "CA2", status: "in-progress", duration: null, answeredBy: null },
      { sid: "CA1", status: "completed", duration: 12, answeredBy: "human" },
    ]);
    expect(await twilioFindCalls(fake([200, { calls: [] }]).f, acct, { to: "+1", from: "+2", since })).toEqual([]);
    expect(await fails(twilioFindCalls(fake([401, { code: 20003, message: "Authenticate" }]).f, acct, { to: "+1", from: "+2", since }))).toMatchObject({ retryable: false, code: "20003" });
    expect((await fails(twilioFindCalls(fake([503, "x"]).f, acct, { to: "+1", from: "+2", since }))).retryable).toBe(true);
    expect(await fails(twilioFindCalls(fake([200, { message: "odd" }]).f, acct, { to: "+1", from: "+2", since }))).toMatchObject({ message: "odd" });
    expect(await fails(twilioFindCalls(fake(new Error("down")).f, acct, { to: "+1", from: "+2", since }))).toMatchObject({ code: UNREACHABLE });
  });
  it("signature: HMAC-SHA1 of the URL then each sorted field and its value", () => {
    const url = "https://api.example.com/api/v1/webhooks/sms?t=abc";
    const params = { To: "+1416", From: "+1647", Body: "Hello", MessageSid: "SM1" };
    const expected = createHmac("sha1", "tok").update(`${url}BodyHelloFrom+1647MessageSidSM1To+1416`).digest("base64");
    expect(twilioSignature("tok", url, params)).toBe(expected);
    expect(verifyTwilioSignature("tok", url, params, expected)).toBe(true);
    expect(verifyTwilioSignature("tok", url, { ...params, Body: "Hellx" }, expected)).toBe(false);
    expect(verifyTwilioSignature("tok", url, params, undefined)).toBe(false);
    expect(verifyTwilioSignature("", url, params, expected)).toBe(false);
  });
  it.each([
    ["delivered", "delivered"],
    ["read", "read"],
    ["undelivered", "failed"],
    ["canceled", "failed"],
    ["sending", "sent"],
    ["accepted", "sent"],
    ["receiving", "queued"],
    [undefined, "queued"],
  ])("status %s → %s", (s, out) => expect(twilioStatus(s)).toBe(out));
});

describe("Telegram", () => {
  it("sends HTML without link previews", async () => {
    const { f, calls } = fake([200, { ok: true, result: { message_id: 77 } }]);
    expect(await telegramSend(f, "123:ABC", "42", "<b>Hi</b>")).toEqual({ providerId: "77", status: "sent" });
    expect(calls[0]!.url).toBe("https://api.telegram.org/bot123:ABC/sendMessage");
    expect(JSON.parse(calls[0]!.init!.body!)).toEqual({ chat_id: "42", text: "<b>Hi</b>", parse_mode: "HTML", disable_web_page_preview: true });
  });
  it("blocked by the user isn't retried; too many requests is", async () => {
    const blocked = await fails(telegramSend(fake([403, { ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }]).f, "t", "1", "x"));
    expect(blocked).toMatchObject({ retryable: false, code: "403", message: "Forbidden: bot was blocked by the user" });
    const busy = await fails(telegramSend(fake([429, { ok: false, error_code: 429, description: "Too Many Requests: retry after 3", parameters: { retry_after: 3 } }]).f, "t", "1", "x"));
    expect(busy.retryable).toBe(true);
  });
  it("sets the webhook with the salon's secret, and reads the bot", async () => {
    const { f, calls } = fake([200, { ok: true, result: true }], [200, { ok: true, result: { username: "glow_bot", first_name: "Glow" } }]);
    await telegramSetWebhook(f, "t", "https://api.x/hooks/telegram/abc", "s3cret");
    expect(JSON.parse(calls[0]!.init!.body!)).toEqual({ url: "https://api.x/hooks/telegram/abc", secret_token: "s3cret" });
    expect(await telegramBotInfo(f, "t")).toEqual({ username: "glow_bot", name: "Glow" });
  });
  it("webhook secret: per salon, checked in constant time", () => {
    const a = telegramWebhookSecret("key", "tenant-a");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(telegramWebhookSecret("key", "tenant-b")).not.toBe(a);
    expect(verifyTelegramWebhook("key", "tenant-a", a)).toBe(true);
    expect(verifyTelegramWebhook("key", "tenant-b", a)).toBe(false);
    expect(verifyTelegramWebhook("key", "tenant-a", null)).toBe(false);
    expect(() => telegramWebhookSecret("", "t")).toThrow();
  });
  it("escapes HTML and reads private text messages only", () => {
    expect(telegramEscape("a<b> & c")).toBe("a&lt;b&gt; &amp; c");
    expect(parseTelegramUpdate({ update_id: 5, message: { message_id: 9, text: "hi", chat: { id: 42, type: "private" }, from: { id: 42, first_name: "Asha", last_name: "K", username: "asha" } } })).toEqual({
      updateId: 5, chatId: "42", messageId: "9", text: "hi", from: { id: "42", name: "Asha K", username: "asha" },
    });
    expect(parseTelegramUpdate({ update_id: 6, message: { message_id: 1, text: "hi", chat: { id: -100, type: "group" } } })).toBeNull();
    expect(parseTelegramUpdate({ update_id: 7, message: { message_id: 1, chat: { id: 1, type: "private" } } })).toBeNull();
    expect(parseTelegramUpdate(null)).toBeNull();
  });
});

describe("Viber", () => {
  it("sends with the salon's name (at most 28 characters)", async () => {
    const { f, calls } = fake([200, { status: 0, status_message: "ok", message_token: 5555 }]);
    expect(await viberSend(f, "vt", "u1==", "Hello", "Glow Studio and Spa on Queen Street West")).toEqual({ providerId: "5555", status: "sent" });
    expect(calls[0]!.url).toBe("https://chatapi.viber.com/pa/send_message");
    expect(calls[0]!.init!.headers!["x-viber-auth-token"]).toBe("vt");
    expect(JSON.parse(calls[0]!.init!.body!)).toEqual({ receiver: "u1==", min_api_version: 1, sender: { name: "Glow Studio and Spa on Queen" }, type: "text", text: "Hello" });
  });
  it("status 12 (too many requests) is retried; another status isn't", async () => {
    expect((await fails(viberSend(fake([200, { status: 12, status_message: "Too many requests" }]).f, "t", "u", "x", "S"))).retryable).toBe(true);
    expect(await fails(viberSend(fake([200, { status: 6, status_message: "receiverNotSubscribed" }]).f, "t", "u", "x", "S"))).toMatchObject({ retryable: false, code: "6" });
    expect((await fails(viberSend(fake([502, ""]).f, "t", "u", "x", "S"))).retryable).toBe(true);
  });
  it("reads the bot; checks the signature of the raw body", async () => {
    expect(await viberBotInfo(fake([200, { status: 0, name: "Glow", uri: "glow" }]).f, "t")).toEqual({ name: "Glow", uri: "glow" });
    const body = '{"event":"message","sender":{"id":"u1","name":"Asha"},"message":{"type":"text","text":"hi"},"message_token":1}';
    const sig = createHmac("sha256", "vt").update(body).digest("hex");
    expect(verifyViberSignature("vt", body, sig)).toBe(true);
    expect(verifyViberSignature("vt", `${body} `, sig)).toBe(false);
    expect(verifyViberSignature("other", body, sig)).toBe(false);
    expect(parseViberCallback(JSON.parse(body))).toEqual({ token: "1", userId: "u1", name: "Asha", text: "hi" });
    expect(parseViberCallback({ event: "subscribed", user: { id: "u1" } })).toBeNull();
  });
});

describe("MSG91 (India)", () => {
  const acct = { authKey: "key123", templateId: "tpl456" };
  it("sends through the flow API: authkey header, the template, the number without +, the message in VAR1, no short links", async () => {
    const { f, calls } = fake([200, { type: "success", message: "5e1e93cad6fc054d8e759a5b" }]);
    expect(await msg91SendSms(f, acct, { to: "+919812345678", body: "Hi & bye" })).toEqual({ providerId: "5e1e93cad6fc054d8e759a5b", status: "queued" });
    expect(calls[0]!.url).toBe("https://control.msg91.com/api/v5/flow");
    expect(calls[0]!.init!.method).toBe("POST");
    expect(calls[0]!.init!.headers).toEqual({ accept: "application/json", authkey: "key123", "content-type": "application/json" });
    expect(JSON.parse(calls[0]!.init!.body!)).toEqual({ template_id: "tpl456", short_url: "0", recipients: [{ mobiles: "919812345678", VAR1: "Hi & bye" }] });
    expect(msg91Mobile("+14165550100")).toBe("14165550100");
  });
  it("anything but a success is a failure: its message when given, retried only on a 5xx, 429 or no answer", async () => {
    let e = await fails(msg91SendSms(fake([200, { type: "error", message: "Invalid authentication key" }]).f, acct, { to: "+91", body: "x" }));
    expect(e).toMatchObject({ message: "Invalid authentication key (MSG91)", retryable: false });
    e = await fails(msg91SendSms(fake([401, { type: "error", message: "Unauthorized" }]).f, acct, { to: "+91", body: "x" }));
    expect(e).toMatchObject({ message: "Unauthorized (MSG91)", retryable: false });
    e = await fails(msg91SendSms(fake([502, "<html>bad gateway</html>"]).f, acct, { to: "+91", body: "x" }));
    expect(e).toMatchObject({ message: "MSG91 answered 502", retryable: true });
    expect((await fails(msg91SendSms(fake([429, {}]).f, acct, { to: "+91", body: "x" }))).retryable).toBe(true);
    expect((await fails(msg91SendSms(fake(new Error("ETIMEDOUT")).f, acct, { to: "+91", body: "x" }))).message).toBe("MSG91 could not be reached: ETIMEDOUT");
    expect((await fails(msg91SendSms(fake([200, { type: "success" }]).f, acct, { to: "+91", body: "x" }))).message).toBe("MSG91 answered 200");
  });
});
