import type { Fetch } from "@salon/channels";
import { ChannelError } from "@salon/channels";
import { waExchangeCode, waNewPin, waPhoneNumbers, waRegisterNumber, waSubscribeApp } from "../src";

function fake(answers: Array<[number, unknown]>) {
  const calls: Array<{ url: string; init: Parameters<Fetch>[1] }> = [];
  const f: Fetch = async (url, init) => {
    calls.push({ url, init });
    const [status, body] = answers[Math.min(calls.length - 1, answers.length - 1)] ?? [500, {}];
    return { ok: status < 400, status, text: async () => JSON.stringify(body) };
  };
  const at = (i: number) => {
    const c = calls[i];
    if (!c) throw new Error(`no call ${i}`);
    return c;
  };
  return { f, calls, at };
}

describe("Embedded Signup onboarding (Tech Provider)", () => {
  it("exchanges the code, subscribes the app, registers the number and reads it, as Meta's docs show", async () => {
    const { f, at } = fake([
      [200, { access_token: "EAAbiz", token_type: "bearer" }],
      [200, { success: true }],
      [200, { success: true }],
      [200, { data: [{ id: "1972385232742141", display_phone_number: "+1 631-555-1111", verified_name: "John's Cake Shop", quality_rating: "UNKNOWN" }, { id: 5 }], paging: {} }],
    ]);
    await expect(waExchangeCode(f, { appId: "236484624622562", appSecret: "s3cret" }, "AQB&x=1")).resolves.toBe("EAAbiz");
    const u = new URL(at(0).url);
    expect(`${u.origin}${u.pathname}`).toBe("https://graph.facebook.com/v25.0/oauth/access_token");
    expect(Object.fromEntries(u.searchParams)).toEqual({ client_id: "236484624622562", client_secret: "s3cret", code: "AQB&x=1" });
    expect(at(0).init?.method).toBe("GET");

    await waSubscribeApp(f, "EAAbiz", "102290129340398");
    expect(at(1).url).toBe("https://graph.facebook.com/v25.0/102290129340398/subscribed_apps");
    expect(at(1).init).toEqual({ method: "POST", headers: { authorization: "Bearer EAAbiz" } });

    await waRegisterNumber(f, "EAAbiz", "106540352242922", "581063");
    expect(at(2).url).toBe("https://graph.facebook.com/v25.0/106540352242922/register");
    expect(at(2).init?.headers).toEqual({ authorization: "Bearer EAAbiz", "content-type": "application/json" });
    expect(JSON.parse(at(2).init?.body ?? "")).toEqual({ messaging_product: "whatsapp", pin: "581063" });

    await expect(waPhoneNumbers(f, "EAAbiz", "102290129340398")).resolves.toEqual([
      { id: "1972385232742141", displayPhoneNumber: "+1 631-555-1111", verifiedName: "John's Cake Shop", qualityRating: "UNKNOWN" },
    ]);
    expect(at(3).url).toBe("https://graph.facebook.com/v25.0/102290129340398/phone_numbers?fields=id,display_phone_number,verified_name,quality_rating");
  });

  it("fails with Meta's words, and not on a success that isn't one", async () => {
    const expired = { error: { message: "Error validating verification code. Please make sure your redirect_uri is identical", type: "OAuthException", code: 100, fbtrace_id: "A" } };
    const e1 = await waExchangeCode(fake([[400, expired]]).f, { appId: "1", appSecret: "2" }, "old").catch((x: unknown) => x);
    expect(e1).toBeInstanceOf(ChannelError);
    expect(e1).toMatchObject({ retryable: false, code: "100", message: `${expired.error.message} (WhatsApp)` });
    await expect(waExchangeCode(fake([[200, { token_type: "bearer" }]]).f, { appId: "1", appSecret: "2" }, "c")).rejects.toBeInstanceOf(ChannelError);
    await expect(waSubscribeApp(fake([[200, { success: false }]]).f, "t", "w")).rejects.toThrow("Subscribing to the account was not confirmed");
    await expect(waRegisterNumber(fake([[503, {}]]).f, "t", "p", "123456")).rejects.toMatchObject({ retryable: true });
    await expect(waRegisterNumber(fake([[200, { success: true }]]).f, "t", "p", "12345")).rejects.toThrow("6 digits");
  });

  it("makes 6-digit PINs", () => {
    for (let i = 0; i < 200; i++) expect(waNewPin()).toMatch(/^\d{6}$/);
  });
});
