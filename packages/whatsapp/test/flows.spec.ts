import type { Fetch } from "@salon/channels";
import { createDecipheriv, privateDecrypt, constants } from "node:crypto";
import {
  waCreateFlow,
  waFlowClient,
  waFlowKeyPair,
  waFlowMessage,
  waFlowOpen,
  WaFlowError,
  waFlowSeal,
  waListMessage,
  waParseWebhook,
  waPublishFlow,
  waSendInteractive,
  waSetBusinessPublicKey,
} from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { f, calls };
}
const keys = waFlowKeyPair();

describe("WhatsApp Flows endpoint encryption (Meta's example: RSA-OAEP SHA-256, AES-128-GCM, inverted IV)", () => {
  it("opens what the app sealed and seals the answer the app can open", () => {
    const app = waFlowClient(keys.publicPem);
    const req = { version: "3.0", action: "data_exchange", screen: "SERVICE", data: { service: "s1" }, flow_token: "tok" };
    const sealed = app.seal(req);
    // The AES key really is RSA-OAEP/SHA-256 under the public key, and the data AES-GCM with the tag at the end.
    const aes = privateDecrypt({ key: keys.privatePem, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: "sha256" }, Buffer.from(sealed.body.encrypted_aes_key, "base64"));
    expect(aes).toHaveLength(16);
    const opened = waFlowOpen(sealed.body, keys.privatePem);
    expect(opened.request).toEqual(req);
    const answer = waFlowSeal({ screen: "DATE", data: { x: 1 } }, opened.aesKey, opened.iv);
    expect(app.open(answer, sealed.aesKey, sealed.iv)).toEqual({ screen: "DATE", data: { x: 1 } });
    // The answer uses the inverted IV: with the request's own IV it doesn't open.
    const raw = Buffer.from(answer, "base64");
    const wrong = createDecipheriv("aes-128-gcm", sealed.aesKey, sealed.iv);
    wrong.setAuthTag(raw.subarray(-16));
    expect(() => Buffer.concat([wrong.update(raw.subarray(0, -16)), wrong.final()])).toThrow();
  });

  it("answers 421 when a request can't be decrypted (another key, tampered, not sealed)", () => {
    const sealed = waFlowClient(waFlowKeyPair().publicPem).seal({ version: "3.0", action: "ping" });
    const err = (fn: () => unknown) => {
      try {
        fn();
      } catch (e) {
        return e;
      }
      return null;
    };
    expect(err(() => waFlowOpen(sealed.body, keys.privatePem))).toMatchObject({ status: 421 });
    const mine = waFlowClient(keys.publicPem).seal({ version: "3.0", action: "ping" });
    const data = Buffer.from(mine.body.encrypted_flow_data, "base64");
    data[0] = data[0]! ^ 1;
    expect(err(() => waFlowOpen({ ...mine.body, encrypted_flow_data: data.toString("base64") }, keys.privatePem))).toBeInstanceOf(WaFlowError);
    expect(err(() => waFlowOpen({ hello: 1 }, keys.privatePem))).toMatchObject({ status: 421 });
  });
});

describe("WhatsApp Flows API and messages", () => {
  it("uploads the business public key form-encoded, creates a published Flow with its endpoint, publishes", async () => {
    const { f, calls } = fake([
      [200, { success: true }],
      [200, { id: "1234567890", success: true, validation_errors: [] }],
      [200, { success: true }],
    ]);
    await waSetBusinessPublicKey(f, "EAAt", "106540352242922", keys.publicPem);
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v25.0/106540352242922/whatsapp_business_encryption");
    expect((calls[0]!.init?.headers as Record<string, string>)["content-type"]).toBe("application/x-www-form-urlencoded");
    expect(new URLSearchParams(calls[0]!.init?.body as string).get("business_public_key")).toBe(keys.publicPem);

    const flowJson = { version: "7.3", data_api_version: "3.0", routing_model: {}, screens: [] };
    await expect(waCreateFlow(f, "EAAt", "102290129340398", { name: "booking_v1", categories: ["APPOINTMENT_BOOKING"], flowJson, endpointUri: "https://api.example.com/f", publish: true })).resolves.toEqual({ id: "1234567890", validationErrors: [] });
    expect(calls[1]!.url).toBe("https://graph.facebook.com/v25.0/102290129340398/flows");
    expect(JSON.parse(calls[1]!.init?.body as string)).toEqual({ name: "booking_v1", categories: ["APPOINTMENT_BOOKING"], flow_json: JSON.stringify(flowJson), endpoint_uri: "https://api.example.com/f", publish: true });
    await waPublishFlow(f, "EAAt", "1234567890");
    expect(calls[2]!.url).toBe("https://graph.facebook.com/v25.0/1234567890/publish");
  });

  it("refuses a key Meta didn't take", async () => {
    const { f } = fake([[400, { error: { message: "Invalid parameter", code: 100 } }]]);
    await expect(waSetBusinessPublicKey(f, "t", "1", "x")).rejects.toThrow("Invalid parameter");
  });

  it("builds list and Flow messages as Meta's examples show, and refuses what Meta would", async () => {
    const list = waListMessage({ body: "How can we help?", button: "Menu", sections: [{ title: "Salon", rows: [{ id: "menu:book", title: "Book", description: "Pick a time" }] }] });
    expect(list).toEqual({ type: "list", body: { text: "How can we help?" }, action: { button: "Menu", sections: [{ title: "Salon", rows: [{ id: "menu:book", title: "Book", description: "Pick a time" }] }] } });
    const eleven = Array.from({ length: 11 }, (_, i) => ({ id: String(i), title: "x" }));
    expect(() => waListMessage({ body: "b", button: "Menu", sections: [{ title: "s", rows: eleven }] })).toThrow("one to ten rows");
    expect(() => waListMessage({ body: "b", button: "A button label too long", sections: [{ title: "s", rows: [{ id: "1", title: "x" }] }] })).toThrow("1-20");
    expect(() => waListMessage({ body: "b", button: "Menu", sections: [{ title: "s", rows: [{ id: "1", title: "A row title that is too long" }] }] })).toThrow("1-24");

    const flow = waFlowMessage({ body: "Book in a few taps", cta: "Book now", flowId: "1234567890", flowToken: "tok" });
    expect(flow).toEqual({ type: "flow", body: { text: "Book in a few taps" }, action: { name: "flow", parameters: { flow_message_version: "3", flow_id: "1234567890", flow_token: "tok", flow_cta: "Book now", flow_action: "data_exchange" } } });
    const { f, calls } = fake([[200, { messages: [{ id: "wamid.1" }] }]]);
    await waSendInteractive(f, { phoneNumberId: "1", accessToken: "t" }, { to: "+16505551234", interactive: flow });
    expect(JSON.parse(calls[0]!.init?.body as string)).toEqual({ messaging_product: "whatsapp", recipient_type: "individual", to: "16505551234", type: "interactive", interactive: flow });
  });

  it("reads a completed Flow (nfm_reply) as Meta's webhook reference shows", () => {
    const items = waParseWebhook({
      object: "whatsapp_business_account",
      entry: [{ id: "1", changes: [{ field: "messages", value: { metadata: { phone_number_id: "106540352242922" }, contacts: [{ profile: { name: "A" }, wa_id: "16505551234" }], messages: [{ context: { from: "15550783881", id: "wamid.flow" }, from: "16505551234", id: "wamid.r", type: "interactive", timestamp: "1", interactive: { type: "nfm_reply", nfm_reply: { name: "flow", body: "Sent", response_json: '{"flow_token": "tok", "appointment": "a1"}' } } }] } }] }],
    });
    expect(items[0]).toMatchObject({ type: "interactive", text: null, buttonId: null, flowReply: { flow_token: "tok", appointment: "a1" } });
  });
});
