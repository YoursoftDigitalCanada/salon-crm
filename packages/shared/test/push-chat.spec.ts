// Phase 14 review fixes in the shared rules: where a push may go (#1), exact keys (#6), the expiry cap (#11), safe
// in-app links (#3), the low-stock summary title (#5), and chat ids in any case (#9).
import { createECDH, randomBytes } from "node:crypto";
import { addChatMembersSchema, createChatChannelSchema, postChatMessageSchema } from "../src/chat";
import { base64urlBytes, isP256dh, isPushAuth, PUSH_EXPIRY_MAX, pushEndpointProblem, pushLowStockTitle, pushPayload, pushSubscribeSchema, safeLink } from "../src/push";

describe("pushEndpointProblem", () => {
  it("lets through the known push services on 443 only", () => {
    for (const u of ["https://fcm.googleapis.com/fcm/send/a", "https://push.services.mozilla.com/wpush/a", "https://updates.push.services.mozilla.com/wpush/v2/a", "https://web.push.apple.com/a", "https://api.push.apple.com/a", "https://wns2-par02p.notify.windows.com/w/?token=a", "https://FCM.googleapis.com:443/a"])
      expect([u, pushEndpointProblem(u)]).toEqual([u, null]);
    for (const u of ["http://fcm.googleapis.com/a", "https://fcm.googleapis.com:444/a", "https://127.0.0.1/a", "https://0x7f.1/a", "https://2130706433/a", "https://[::1]/a", "https://[::ffff:127.0.0.1]/a", "https://10.0.0.1/a", "https://localhost/a", "https://fcm.googleapis.com.evil.test/a", "https://evilpush.apple.com/a", "https://a@fcm.googleapis.com/a", "not a url"])
      expect([u, pushEndpointProblem(u)]).not.toEqual([u, null]);
  });
});

describe("keys", () => {
  it("decode exactly: a real P-256 point and 16-byte auth pass; anything else fails", () => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const p = ecdh.getPublicKey();
    expect(isP256dh(p.toString("base64url"))).toBe(true);
    expect(isP256dh(`${p.toString("base64url")}=`)).toBe(true);
    expect(isP256dh(Buffer.concat([Buffer.from([3]), p.subarray(1)]).toString("base64url"))).toBe(false);
    expect(isP256dh(p.subarray(0, 64).toString("base64url"))).toBe(false);
    expect(isP256dh("+".repeat(87))).toBe(false);
    expect(isPushAuth(randomBytes(16).toString("base64url"))).toBe(true);
    expect(isPushAuth(randomBytes(17).toString("base64url"))).toBe(false);
    const b = randomBytes(40);
    expect(Buffer.from(base64urlBytes(b.toString("base64url"))!)).toEqual(b);
    expect(base64urlBytes("A")).toBeNull();
  });

  it("the subscribe schema refuses an expiry a Date can't hold", () => {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const d = { endpoint: "https://fcm.googleapis.com/fcm/send/a", keys: { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } };
    expect(pushSubscribeSchema.safeParse({ ...d, expirationTime: PUSH_EXPIRY_MAX }).success).toBe(true);
    expect(pushSubscribeSchema.safeParse({ ...d, expirationTime: 8.64e15 }).success).toBe(false);
  });
});

describe("safeLink", () => {
  it("keeps in-app paths; drops backslashes, control characters, and anything not starting with one '/'", () => {
    expect(safeLink("/messages/1?x=%5C")).toBe("/messages/1?x=%5C");
    for (const l of ["/\\evil.test", "/\t/evil.test", "/\n", "/a\u0000", "//evil.test", "https://evil.test", "evil", "", null, undefined, `/${"a".repeat(600)}`])
      expect([l, safeLink(l)]).toEqual([l, null]);
    expect(pushPayload({ tenantId: "t", salon: "S", type: "x", link: "/\\evil.test" }).link).toBe("/");
  });

  it("the low-stock summary title counts items in the person's language", () => {
    expect(pushLowStockTitle("en", 1)).toBe("1 item is low on stock");
    expect(pushLowStockTitle("fr", 4)).toBe("4 articles sont presque épuisés");
    expect(pushLowStockTitle("xx", 2)).toBe("2 items are low on stock");
    expect(pushPayload({ tenantId: "t", salon: "S", type: "low_stock", link: "/inventory", lowStockCount: 3 }).title).toBe("3 items are low on stock");
  });
});

describe("chat ids in any case", () => {
  const A = "0F8FAD5B-D9CB-469F-A165-70867728950E";
  it("are lowercased and de-duplicated", () => {
    const c = createChatChannelSchema.parse({ kind: "channel", name: "x", memberIds: [A, A.toLowerCase()] });
    expect(c.kind === "channel" && c.memberIds).toEqual([A.toLowerCase()]);
    expect(createChatChannelSchema.parse({ kind: "dm", userId: A })).toEqual({ kind: "dm", userId: A.toLowerCase() });
    expect(postChatMessageSchema.parse({ body: "hi", mentions: [A, A.toLowerCase()] }).mentions).toEqual([A.toLowerCase()]);
    expect(addChatMembersSchema.parse({ userIds: [A, A.toLowerCase()] }).userIds).toEqual([A.toLowerCase()]);
  });
});
