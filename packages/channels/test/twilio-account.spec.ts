// Phase 18A: a salon's own Twilio account for calls. The keys are checked against Twilio's Account resource and a
// number against the account's IncomingPhoneNumbers, with a fake fetch (no network in tests).
import { ChannelError, type Fetch, TWILIO_AUTH_FAILED, twilioFetchAccount, twilioFindIncomingNumber, UNREACHABLE } from "../src";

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
const acct = { accountSid: "AC123", authToken: "tok" };
const basic = `Basic ${Buffer.from("AC123:tok").toString("base64")}`;

describe("twilioFetchAccount", () => {
  it("GETs the Account resource with Basic auth", async () => {
    const { f, calls } = fake([200, { sid: "AC123", friendly_name: "Glow", status: "active" }]);
    expect(await twilioFetchAccount(f, acct)).toEqual({ sid: "AC123", friendlyName: "Glow", status: "active" });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123.json");
    expect(calls[0]!.init).toMatchObject({ method: "GET", headers: { authorization: basic } });
    expect(calls[0]!.init?.body).toBeUndefined();
  });

  it("wrong or expired keys (401) are TWILIO_AUTH_FAILED and not retryable; Twilio down is retryable", async () => {
    expect(await fails(twilioFetchAccount(fake([401, { code: 20003, message: "Authenticate", status: 401 }]).f, acct))).toMatchObject({
      retryable: false,
      code: TWILIO_AUTH_FAILED,
      message: "Authenticate (Twilio 20003)",
    });
    expect(await fails(twilioFetchAccount(fake([404, { code: 20404, message: "Not found" }]).f, acct))).toMatchObject({ retryable: false, code: "20404" });
    expect((await fails(twilioFetchAccount(fake([503, "down"]).f, acct))).retryable).toBe(true);
    expect(await fails(twilioFetchAccount(fake(new Error("ECONNRESET")).f, acct))).toMatchObject({ retryable: true, code: UNREACHABLE });
    // An answer without the account's fields is not a yes.
    expect(await fails(twilioFetchAccount(fake([200, {}]).f, acct))).toMatchObject({ message: "Twilio answered 200" });
  });
});

describe("twilioFindIncomingNumber", () => {
  it("asks for the number and keeps only an exact match", async () => {
    const { f, calls } = fake([200, { incoming_phone_numbers: [{ sid: "PN2", phone_number: "+141655501001" }, { sid: "PN1", phone_number: "+14165550100" }] }]);
    expect(await twilioFindIncomingNumber(f, acct, "+14165550100")).toEqual({ sid: "PN1", phoneNumber: "+14165550100" });
    expect(calls[0]!.url).toBe("https://api.twilio.com/2010-04-01/Accounts/AC123/IncomingPhoneNumbers.json?PhoneNumber=%2B14165550100&PageSize=20");
    expect(calls[0]!.init).toMatchObject({ method: "GET", headers: { authorization: basic } });
  });

  it("null when the account doesn't have it; errors as Twilio's", async () => {
    expect(await twilioFindIncomingNumber(fake([200, { incoming_phone_numbers: [] }]).f, acct, "+14165550100")).toBeNull();
    expect(await twilioFindIncomingNumber(fake([200, { incoming_phone_numbers: [{ sid: "PN2", phone_number: "+14165550199" }] }]).f, acct, "+14165550100")).toBeNull();
    expect(await fails(twilioFindIncomingNumber(fake([401, { code: 20003, message: "Authenticate" }]).f, acct, "+14165550100"))).toMatchObject({ code: TWILIO_AUTH_FAILED });
    expect((await fails(twilioFindIncomingNumber(fake([500, "x"]).f, acct, "+14165550100"))).retryable).toBe(true);
  });
});
