import { channelConnectSchema } from "../src/channels";

const twilio = { accountSid: `AC${"a".repeat(32)}`, authToken: "0".repeat(31) + "1", from: "+16475550123" };
const msg91 = { authKey: "412345AbCdEf0123456789", templateId: "64f0c3a1d6fc054d8e759a5b" };
const issues = (v: unknown) => {
  const p = channelConnectSchema.safeParse(v);
  return p.success ? {} : Object.fromEntries(p.error.issues.map((i) => [i.path.join("."), i.message]));
};

describe("connecting a text provider", () => {
  it("Twilio needs its SID, token and number; MSG91 its authkey and DLT template", () => {
    expect(channelConnectSchema.safeParse({ channel: "sms", provider: "twilio", ...twilio }).success).toBe(true);
    expect(channelConnectSchema.safeParse({ channel: "sms", provider: "msg91", ...msg91 }).success).toBe(true);
    expect(issues({ channel: "sms", provider: "msg91", authKey: msg91.authKey })).toEqual({ templateId: "Required" });
    expect(issues({ channel: "sms", provider: "twilio", ...twilio, from: undefined })).toEqual({ from: "Required" });
  });
  it("one provider's fields only, and each checked", () => {
    expect(issues({ channel: "sms", provider: "msg91", ...msg91, from: "+16475550123" })).toEqual({ from: "Not used with MSG91" });
    expect(issues({ channel: "sms", provider: "twilio", ...twilio, templateId: msg91.templateId })).toEqual({ templateId: "Not used with Twilio" });
    expect(issues({ channel: "sms", provider: "msg91", authKey: "has spaces in it", templateId: "x" })).toEqual({
      authKey: "Paste the authkey from MSG91: letters and digits",
      templateId: "Paste the template id from MSG91: letters and digits",
    });
    expect(issues({ channel: "sms", provider: "exotel", ...twilio })).toHaveProperty("provider");
    // The bots are as before.
    expect(channelConnectSchema.safeParse({ channel: "viber", authToken: "a".repeat(24) }).success).toBe(true);
  });
});
