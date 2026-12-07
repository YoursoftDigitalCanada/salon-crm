import { campaignSaveSchema, campaignSendSchema, campaignUnknownWords } from "../src/campaigns";

const base = { name: "Spring", channel: "email", subject: "Spring at {{salon}}", body: "Hi {{first_name}}" };
const paths = (body: unknown) => {
  const r = campaignSaveSchema.safeParse(body);
  return r.success ? [] : r.error.issues.map((i) => i.path.join("."));
};

describe("campaigns", () => {
  it("an email needs a subject; a text drops it; null segment is everyone", () => {
    expect(paths(base)).toEqual([]);
    expect(paths({ ...base, subject: "  " })).toEqual(["subject"]);
    const text = campaignSaveSchema.parse({ ...base, channel: "sms" });
    expect(text).toEqual(expect.objectContaining({ subject: null, segmentId: null }));
  });

  it("only the words it can fill, no stray braces, and the channel's length", () => {
    expect(campaignUnknownWords("Hi {{ first_name }}, from {{salon}} to {{client_name}}")).toEqual([]);
    expect(campaignUnknownWords("Hi {{date}} {{first_name}")).toEqual(["date", "{{first_name}"]);
    expect(paths({ ...base, subject: "{{service}}" })).toEqual(["subject"]);
    expect(paths({ ...base, channel: "sms", body: "x".repeat(640) })).toEqual([]);
    expect(paths({ ...base, channel: "sms", body: "x".repeat(641) })).toEqual(["body"]);
    expect(paths({ ...base, body: "x".repeat(5000) })).toEqual([]);
    expect(paths({ ...base, body: "x".repeat(5001) })).toEqual(["body"]);
    expect(paths({ ...base, channel: "whatsapp" })).toEqual(["channel"]);
  });

  it("send: now, or a time with its offset", () => {
    expect(campaignSendSchema.parse({})).toEqual({ at: null });
    expect(campaignSendSchema.safeParse({ at: "2027-01-01T10:00:00+05:30" }).success).toBe(true);
    expect(campaignSendSchema.safeParse({ at: "tomorrow" }).success).toBe(false);
  });
});
