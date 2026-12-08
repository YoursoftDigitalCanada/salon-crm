import { createHmac } from "node:crypto";
import type { Fetch } from "@salon/channels";
import { ChannelError } from "@salon/channels";
import { waParseWebhook, waSendButtons, waSendTemplate, waSendText, waVerifyChallenge, waVerifySignature } from "../src";

const acct = { phoneNumberId: "106540352242922", accessToken: "EAAtest" };

function fake(status: number, body: unknown) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  const at = (i: number) => {
    const c = calls[i];
    if (!c) throw new Error(`no call ${i}`);
    return c;
  };
  return { f, calls, at };
}
const ok = { messaging_product: "whatsapp", contacts: [{ input: "+16505551234", wa_id: "16505551234" }], messages: [{ id: "wamid.HBgL1" }] };
const sent = (c: { init: Parameters<Fetch>[1] }) => JSON.parse(c.init?.body ?? "{}");

describe("WhatsApp Cloud API sends", () => {
  it("sends a text, a template and reply buttons as Meta's reference shows", async () => {
    const { f, at } = fake(200, ok);
    await expect(waSendText(f, acct, { to: "+16505551234", body: "Hi Asha" })).resolves.toEqual({ providerId: "wamid.HBgL1", status: "queued" });
    expect(at(0).url).toBe("https://graph.facebook.com/v25.0/106540352242922/messages");
    expect(at(0).init?.method).toBe("POST");
    expect(at(0).init?.headers).toEqual({ authorization: "Bearer EAAtest", "content-type": "application/json" });
    expect(sent(at(0))).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "16505551234", type: "text", text: { body: "Hi Asha", preview_url: false } });

    await waSendTemplate(f, acct, { to: "+919812345678", name: "reminder_v1", locale: "en-US", components: [{ type: "body", parameters: [{ type: "text", text: "Asha" }] }] });
    expect(sent(at(1))).toEqual({
      messaging_product: "whatsapp",
      recipient_type: "individual",
      to: "919812345678",
      type: "template",
      template: { name: "reminder_v1", language: { code: "en_US", policy: "deterministic" }, components: [{ type: "body", parameters: [{ type: "text", text: "Asha" }] }] },
    });
    await waSendTemplate(f, acct, { to: "+16505551234", name: "hello_world", locale: "hi" });
    expect(sent(at(2)).template).toEqual({ name: "hello_world", language: { code: "hi", policy: "deterministic" } });

    await waSendButtons(f, acct, { to: "+16505551234", body: "Tomorrow 10:00?", buttons: [{ id: "confirm:a1", title: "Confirm" }, { id: "cancel:a1", title: "Cancel" }], footer: "Salon" });
    expect(sent(at(3)).interactive).toEqual({
      type: "button",
      body: { text: "Tomorrow 10:00?" },
      footer: { text: "Salon" },
      action: { buttons: [{ type: "reply", reply: { id: "confirm:a1", title: "Confirm" } }, { type: "reply", reply: { id: "cancel:a1", title: "Cancel" } }] },
    });
  });

  it("refuses buttons Meta would refuse, before calling", async () => {
    const { f, calls } = fake(200, ok);
    const b = (title: string, id = "x") => ({ id, title });
    expect(() => waSendButtons(f, acct, { to: "+1", body: "x", buttons: [] })).toThrow("one to three");
    expect(() => waSendButtons(f, acct, { to: "+1", body: "x", buttons: [b("a", "1"), b("b", "2"), b("c", "3"), b("d", "4")] })).toThrow("one to three");
    expect(() => waSendButtons(f, acct, { to: "+1", body: "x", buttons: [b("123456789012345678901")] })).toThrow("1-20");
    expect(() => waSendButtons(f, acct, { to: "+1", body: "x", buttons: [b("a", " x")] })).toThrow("no outer spaces");
    expect(() => waSendButtons(f, acct, { to: "+1", body: "x", buttons: [b("Same", "1"), b("Same", "2")] })).toThrow("unique");
    expect(calls).toHaveLength(0);
  });

  it("tells failures that can get better from those that can't, by Meta's code", async () => {
    const err = (code: number, message: string, details?: string) => ({ error: { message, type: "OAuthException", code, ...(details ? { error_data: { messaging_product: "whatsapp", details } } : {}), fbtrace_id: "Az8" } });
    const cases: Array<[number, unknown, boolean, string]> = [
      [400, err(130429, "(#130429) Rate limit hit", "Cloud API message throughput has been reached."), true, "(#130429) Rate limit hit: Cloud API message throughput has been reached. (WhatsApp)"],
      [400, err(131056, "(#131056) Pair rate limit hit"), true, "(#131056) Pair rate limit hit (WhatsApp)"],
      [500, err(131000, "(#131000) Something went wrong"), true, "(#131000) Something went wrong (WhatsApp)"],
      [401, err(190, "Invalid OAuth access token"), false, "Invalid OAuth access token (WhatsApp)"],
      [400, err(131047, "(#131047) Re-engagement message"), false, "(#131047) Re-engagement message (WhatsApp)"],
      [400, err(131026, "(#131026) Message undeliverable"), false, "(#131026) Message undeliverable (WhatsApp)"],
      [503, {}, true, "WhatsApp answered 503 (WhatsApp)"],
      [400, {}, false, "WhatsApp answered 400 (WhatsApp)"],
      [200, { messaging_product: "whatsapp", messages: [] }, false, "WhatsApp answered 200 (WhatsApp)"],
    ];
    for (const [status, body, retryable, message] of cases) {
      const { f } = fake(status, body);
      const e = await waSendText(f, acct, { to: "+16505551234", body: "x" }).catch((x: unknown) => x);
      expect(e).toBeInstanceOf(ChannelError);
      expect({ retryable: (e as ChannelError).retryable, message: (e as ChannelError).message }).toEqual({ retryable, message });
    }
    const down: Fetch = async () => {
      throw new Error("ECONNRESET");
    };
    await expect(waSendText(down, acct, { to: "+1", body: "x" })).rejects.toMatchObject({ retryable: true });
  });
});

describe("WhatsApp webhooks", () => {
  it("sends to a client known only by Meta's user id in `recipient`, as Meta's BSUID page shows", async () => {
    const { f, at } = fake(200, ok);
    await waSendText(f, acct, { to: "US.13491208655302741918", body: "Hi" });
    expect(sent(at(0))).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", recipient: "US.13491208655302741918", type: "text", text: { body: "Hi", preview_url: false } });
    await waSendText(f, acct, { to: "+16505551234", body: "Hi" });
    expect(sent(at(1))).toMatchObject({ to: "16505551234" });
    expect(sent(at(1))).not.toHaveProperty("recipient");
  });

  it("reads photos, files, voice notes and places as Meta's webhook reference shows", () => {
    const wrap = (m: object) => ({
      object: "whatsapp_business_account",
      entry: [{ id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: "106540352242922" }, contacts: [{ profile: { name: "Sheena" }, wa_id: "16505551234" }], messages: [{ from: "16505551234", id: "wamid.x", timestamp: "1", ...m }] } }] }],
    });
    const one = (m: object) => waParseWebhook(wrap(m))[0];
    expect(one({ type: "image", image: { caption: "Taj Mahal", mime_type: "image/jpeg", sha256: "x", id: "1003383421387256", url: "https://lookaside.fbsbx.com/x" } })).toMatchObject({
      type: "image",
      text: "Taj Mahal",
      media: { id: "1003383421387256", mimeType: "image/jpeg", filename: null, voice: false },
    });
    expect(one({ type: "document", document: { caption: "my receipt", filename: "receipt.pdf", mime_type: "application/pdf", id: "7" } })).toMatchObject({ text: "my receipt", media: { id: "7", filename: "receipt.pdf" } });
    expect(one({ type: "audio", audio: { mime_type: "audio/ogg; codecs=opus", id: "1908647269898587", voice: true } })).toMatchObject({ text: null, media: { id: "1908647269898587", voice: true } });
    expect(one({ type: "location", location: { address: "101 Forest Ave, Palo Alto, CA 94301", latitude: 37.44, longitude: -122.16, name: "Philz Coffee" } })).toMatchObject({ text: "Philz Coffee, 101 Forest Ave, Palo Alto, CA 94301", media: null });
    expect(one({ type: "location", location: { latitude: 37.44, longitude: -122.16 } })).toMatchObject({ text: "37.44, -122.16" });
    expect(one({ type: "reaction", reaction: { message_id: "wamid.ours", emoji: "👍" } })).toMatchObject({ type: "reaction", text: null, media: null });
  });

  it("answers Meta's handshake only with our verify token", () => {
    const q = { "hub.mode": "subscribe", "hub.challenge": "1158201444", "hub.verify_token": "our-token" };
    expect(waVerifyChallenge(q, "our-token")).toBe("1158201444");
    expect(waVerifyChallenge({ ...q, "hub.verify_token": "other" }, "our-token")).toBeNull();
    expect(waVerifyChallenge({ ...q, "hub.mode": "unsubscribe" }, "our-token")).toBeNull();
    expect(waVerifyChallenge({ ...q, "hub.challenge": "" }, "our-token")).toBeNull();
    expect(waVerifyChallenge(q, "")).toBeNull();
  });

  it("checks X-Hub-Signature-256 over the raw body", () => {
    const body = '{"object":"whatsapp_business_account","entry":[]}';
    const sig = "sha256=" + createHmac("sha256", "app-secret").update(body).digest("hex");
    expect(waVerifySignature("app-secret", body, sig)).toBe(true);
    expect(waVerifySignature("app-secret", Buffer.from(body), sig)).toBe(true);
    expect(waVerifySignature("other-secret", body, sig)).toBe(false);
    expect(waVerifySignature("app-secret", body + " ", sig)).toBe(false);
    expect(waVerifySignature("app-secret", body, sig.slice(7))).toBe(false);
    expect(waVerifySignature("app-secret", body, "sha256=zz")).toBe(false);
    expect(waVerifySignature("app-secret", body, null)).toBe(false);
    expect(waVerifySignature("", body, sig)).toBe(false);
  });

  it("reads Meta's user_preferences webhook: a user stopping or resuming marketing messages (Phase 17)", () => {
    const body = {
      object: "whatsapp_business_account",
      entry: [
        {
          id: "102290129340398",
          changes: [
            {
              field: "user_preferences",
              value: {
                messaging_product: "whatsapp",
                metadata: { display_phone_number: "15550783881", phone_number_id: "106540352242922" },
                contacts: [{ wa_id: "14165550123", user_id: "CA.1" }],
                user_preferences: [
                  { wa_id: "14165550123", user_id: "CA.1", detail: "User requested to stop marketing messages", category: "marketing_messages", value: "stop", timestamp: 1749416383 },
                  { user_id: "CA.2", detail: "User requested to resume marketing messages", category: "marketing_messages", value: "resume", timestamp: 1749416384 },
                  { wa_id: "1", category: "something_else", value: "stop", timestamp: 1 },
                  { wa_id: "2", category: "marketing_messages", value: "maybe", timestamp: 1 },
                ],
              },
            },
          ],
        },
      ],
    };
    expect(waParseWebhook(body)).toEqual([
      { kind: "preference", phoneNumberId: "106540352242922", address: "+14165550123", value: "stop", at: new Date(1749416383000) },
      { kind: "preference", phoneNumberId: "106540352242922", address: "CA.2", value: "resume", at: new Date(1749416384000) },
    ]);
  });

  it("reads messages, button taps and statuses, and skips the rest", () => {
    const wrap = (value: object, field = "messages") => ({
      object: "whatsapp_business_account",
      entry: [{ id: "102290129340398", changes: [{ field, value: { messaging_product: "whatsapp", metadata: { display_phone_number: "15550783881", phone_number_id: "106540352242922" }, ...value } }] }],
    });
    const contacts = [{ profile: { name: "Sheena Nelson" }, wa_id: "16505551234", user_id: "US.134" }];
    const base = { from: "16505551234", from_user_id: "US.134", timestamp: "1749416383" };
    const items = waParseWebhook(
      wrap({
        contacts,
        messages: [
          { ...base, id: "wamid.t", type: "text", text: { body: "Does it come in another color?" } },
          { ...base, id: "wamid.b", type: "interactive", context: { from: "15550783881", id: "wamid.ours" }, interactive: { type: "button_reply", button_reply: { id: "cancel:a1", title: "Cancel" } } },
          { ...base, id: "wamid.q", type: "button", button: { payload: "Unsubscribe", text: "Unsubscribe" } },
          { ...base, id: "wamid.i", type: "image", image: { id: "1" } },
          { from: "16505551234", type: "text" },
        ],
      }),
    );
    expect(items).toEqual([
      { kind: "message", phoneNumberId: "106540352242922", from: "+16505551234", userId: "US.134", name: "Sheena Nelson", id: "wamid.t", at: new Date(1749416383000), type: "text", text: "Does it come in another color?", buttonId: null, contextId: null, media: null },
      { kind: "message", phoneNumberId: "106540352242922", from: "+16505551234", userId: "US.134", name: "Sheena Nelson", id: "wamid.b", at: new Date(1749416383000), type: "interactive", text: "Cancel", buttonId: "cancel:a1", contextId: "wamid.ours", media: null },
      { kind: "message", phoneNumberId: "106540352242922", from: "+16505551234", userId: "US.134", name: "Sheena Nelson", id: "wamid.q", at: new Date(1749416383000), type: "button", text: "Unsubscribe", buttonId: "Unsubscribe", contextId: null, media: null },
      { kind: "message", phoneNumberId: "106540352242922", from: "+16505551234", userId: "US.134", name: "Sheena Nelson", id: "wamid.i", at: new Date(1749416383000), type: "image", text: null, buttonId: null, contextId: null, media: { id: "1", mimeType: null, filename: null, voice: false } },
    ]);

    // A user with a username may hide their number: the BSUID still identifies them.
    const hidden = waParseWebhook(wrap({ contacts: [{ profile: { name: "A" }, user_id: "US.9" }], messages: [{ from_user_id: "US.9", id: "wamid.h", timestamp: "1", type: "text", text: { body: "hi" } }] }));
    expect(hidden[0]).toMatchObject({ from: null, userId: "US.9", name: "A" });

    const statuses = waParseWebhook(
      wrap({
        statuses: [
          { id: "wamid.s1", status: "delivered", timestamp: "1750263773", recipient_id: "16505551234" },
          { id: "wamid.s2", status: "failed", timestamp: "1750263774", errors: [{ code: 131049, title: "This message was not delivered to maintain healthy ecosystem engagement." }] },
          { id: "wamid.s3", status: "warning", timestamp: "1" },
          { id: "wamid.s4", status: "sent", timestamp: "1750263775", pricing: { billable: true, pricing_model: "PMP", type: "regular", category: "marketing" } },
          { id: "wamid.s5", status: "delivered", timestamp: "1750263776", pricing: { billable: false, pricing_model: "PMP", type: "free_customer_service", category: "service" } },
          { id: "wamid.s6", status: "delivered", timestamp: "1750263777", pricing: { billable: true, pricing_model: "CBP", category: "utility" } },
        ],
      }),
    );
    expect(statuses).toEqual([
      { kind: "status", phoneNumberId: "106540352242922", id: "wamid.s1", status: "delivered", at: new Date(1750263773000), error: null, pricing: null },
      { kind: "status", phoneNumberId: "106540352242922", id: "wamid.s2", status: "failed", at: new Date(1750263774000), error: { code: 131049, title: "This message was not delivered to maintain healthy ecosystem engagement." }, pricing: null },
      { kind: "status", phoneNumberId: "106540352242922", id: "wamid.s4", status: "sent", at: new Date(1750263775000), error: null, pricing: { category: "marketing", type: "regular", model: "PMP" } },
      { kind: "status", phoneNumberId: "106540352242922", id: "wamid.s5", status: "delivered", at: new Date(1750263776000), error: null, pricing: { category: "service", type: "free_customer_service", model: "PMP" } },
      // An older payload with only `billable`.
      { kind: "status", phoneNumberId: "106540352242922", id: "wamid.s6", status: "delivered", at: new Date(1750263777000), error: null, pricing: { category: "utility", type: "regular", model: "CBP" } },
    ]);

    expect(waParseWebhook(wrap({ messages: [{ ...base, id: "x", type: "text", text: { body: "x" } }] }, "account_update"))).toEqual([]);
    expect(waParseWebhook({ object: "page", entry: [] })).toEqual([]);
    expect(waParseWebhook(null)).toEqual([]);
    expect(waParseWebhook({ object: "whatsapp_business_account", entry: [{ changes: [{ field: "messages", value: { messages: [{ id: "x" }] } }] }] })).toEqual([]);
  });
});
