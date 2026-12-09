// Phase 18C: a salon's own Meta app. The calls are Meta's documented endpoints (debug_token, the phone number node).
import { createHmac } from "node:crypto";
import type { Fetch } from "@salon/channels";
import { ChannelError } from "@salon/channels";
import { WA_OWN_APP_FIELDS, WA_REQUIRED_SCOPES, waDebugToken, waPhoneNumber, waVerifyChallenge, waVerifySignature } from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  return { f, calls };
}

describe("own Meta app", () => {
  it("debug_token: the app's token inspects the salon's token", async () => {
    const { f, calls } = fake([[200, { data: { app_id: "123456789012345", type: "SYSTEM_USER", is_valid: true, scopes: ["whatsapp_business_messaging", "whatsapp_business_management", 7] } }]]);
    await expect(waDebugToken(f, { appId: "123456789012345", appSecret: "0123456789abcdef0123456789abcdef" }, "EAAsys")).resolves.toEqual({
      isValid: true,
      appId: "123456789012345",
      scopes: ["whatsapp_business_messaging", "whatsapp_business_management"],
    });
    const u = new URL(calls[0]!.url);
    expect(`${u.origin}${u.pathname}`).toBe("https://graph.facebook.com/v25.0/debug_token");
    expect(Object.fromEntries(u.searchParams)).toEqual({ input_token: "EAAsys", access_token: "123456789012345|0123456789abcdef0123456789abcdef" });
    expect(calls[0]!.init?.method).toBe("GET");
  });

  it("debug_token: an invalid token is not valid; a wrong app secret is Meta's error (without the secret in it)", async () => {
    const { f } = fake([
      [200, { data: { is_valid: false, error: { code: 190, message: "Invalid OAuth access token." } } }],
      [400, { error: { message: "Invalid OAuth access token signature.", type: "OAuthException", code: 190 } }],
    ]);
    await expect(waDebugToken(f, { appId: "1234567", appSecret: "x".repeat(32) }, "bad")).resolves.toEqual({ isValid: false, appId: null, scopes: [] });
    const err = await waDebugToken(f, { appId: "1234567", appSecret: "y".repeat(32) }, "bad").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ChannelError);
    expect((err as ChannelError).code).toBe("190");
    expect((err as ChannelError).message).not.toContain("y".repeat(32));
  });

  it("reads one number with the token", async () => {
    const { f, calls } = fake([[200, { id: "106540352242922", display_phone_number: "+1 416-555-0100", verified_name: "Glow", quality_rating: "GREEN" }]]);
    await expect(waPhoneNumber(f, "EAAsys", "106540352242922")).resolves.toEqual({ id: "106540352242922", displayPhoneNumber: "+1 416-555-0100", verifiedName: "Glow", qualityRating: "GREEN" });
    expect(calls[0]!.url).toBe("https://graph.facebook.com/v25.0/106540352242922?fields=display_phone_number,verified_name,quality_rating");
    expect(calls[0]!.init?.headers).toEqual({ authorization: "Bearer EAAsys" });
  });

  it("a number the token can't read is Meta's error, by its code", async () => {
    const { f } = fake([[400, { error: { message: "Unsupported get request.", type: "GraphMethodException", code: 100 } }]]);
    const err = await waPhoneNumber(f, "EAAsys", "1065403").catch((e: unknown) => e);
    expect((err as ChannelError).code).toBe("100");
  });

  it("lists the scopes and webhook fields the owner is told about", () => {
    expect([...WA_REQUIRED_SCOPES]).toEqual(["whatsapp_business_messaging", "whatsapp_business_management"]);
    expect([...WA_OWN_APP_FIELDS]).toEqual(["messages", "message_template_status_update", "phone_number_quality_update", "account_update", "user_preferences"]);
  });

  it("each salon's own verify token and app secret are checked as the platform's are", () => {
    const q = { "hub.mode": "subscribe", "hub.challenge": "42", "hub.verify_token": "salon-a-verify-token-0123456789" };
    expect(waVerifyChallenge(q, "salon-a-verify-token-0123456789")).toBe("42");
    expect(waVerifyChallenge(q, "salon-b-verify-token-0123456789")).toBeNull();
    const body = '{"object":"whatsapp_business_account"}';
    const sig = `sha256=${createHmac("sha256", "secretA0123456789").update(body).digest("hex")}`;
    expect(waVerifySignature("secretA0123456789", body, sig)).toBe(true);
    expect(waVerifySignature("secretB0123456789", body, sig)).toBe(false);
  });
});
