// Phase 18A: a salon's own Twilio account for AI phone calls, API side (Settings → Channels → Phone calls). The keys
// are checked with Twilio (CHANNELS_MODE=fake answers as Twilio does: an all-zeros token is refused, a number ending
// in 9999 isn't in the account, a call to one ending in 9999 is refused), kept encrypted, and never shown, logged or
// audited. A number is added only from the salon's own account, once across all salons; only those numbers are
// removable. The account can't be disconnected or swapped while numbers it holds remain. The owner's test call rings
// their own phone from one of those numbers through the salon's own account, 3 per 10 minutes per salon.
import { createHmac, randomInt } from "node:crypto";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register as signUp } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const SID = () => `AC${createHmac("md5", String(Math.random())).digest("hex")}`;
const TOKEN = "0123456789abcdef0123456789abcdef";
const OTHER_TOKEN = "fedcba9876543210fedcba9876543210";
let n = 0;
/** A number nobody else has (phone_numbers.e164 is unique across salons); never ending in 9999. */
const uniqueNumber = (): string => {
  const e = `+1437${randomInt(100_000, 999_999)}${++n % 10}`;
  return e.endsWith("9999") ? uniqueNumber() : e;
};
type Sent = { data: { provider: string; method: string; account: string; body: Record<string, string> }[] };
const sent = async (account: string) => ((await call(h, "GET", `/dev/channels?provider=twilio&account=${encodeURIComponent(account)}`)).body as Sent).data;

async function salon() {
  const o = await signUp(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  return { ...o, tenantId, agentId };
}
async function connected() {
  const s = await salon();
  const sid = SID();
  const r = await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: sid, authToken: TOKEN } });
  expect([r.status, r.status === 200 ? null : r.body]).toEqual([200, null]);
  return { ...s, sid };
}
const add = (token: string, body: Record<string, unknown>) => call(h, "POST", "/phone-numbers", { token, body });
/** Everything the API said or kept that could carry the token. */
const noToken = (...things: unknown[]) => {
  for (const t of things) expect(JSON.stringify(t)).not.toMatch(new RegExp(`${TOKEN}|${OTHER_TOKEN}`));
};

describe("the salon's Twilio account for calls", () => {
  it("connects: keys checked with Twilio, kept encrypted, never shown or audited; the webhook URL to set", async () => {
    const s = await salon();
    const before = await call(h, "GET", "/channels/voice", { token: s.token });
    expect(before.body).toEqual({
      fake: true,
      connected: false,
      account: null,
      name: null,
      connectedAt: null,
      canReuseSms: false,
      sameAsSms: false,
      webhookUrl: "http://localhost:4100/api/v1/twilio/incoming",
      myPhone: null,
      numbers: [],
    });
    const sid = SID();
    const r = await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: sid, authToken: TOKEN } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ connected: true, account: `AC…${sid.slice(-4)}`, name: "Salon (test mode)" });
    const [row] = await q("SELECT config_enc, status FROM channel_accounts WHERE tenant_id = $1 AND channel = 'voice' AND deleted_at IS NULL", [s.tenantId]);
    expect(row.status).toBe("connected");
    expect(row.config_enc).not.toContain(TOKEN);
    expect(row.config_enc).not.toContain(sid);
    const audits = await q("SELECT action, diff FROM audit_logs WHERE tenant_id = $1 AND action LIKE 'channels.%'", [s.tenantId]);
    expect(audits).toEqual([{ action: "channels.connect", diff: { channel: "voice", account: `AC…${sid.slice(-4)}`, reusedSms: false } }]);
    noToken(r.body, audits, await call(h, "GET", "/channels/voice", { token: s.token }));
  });

  it("refuses bad or revoked keys (Twilio's 401) on the token field, and wrong formats before asking Twilio", async () => {
    const s = await salon();
    const bad = await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: SID(), authToken: "0".repeat(32) } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.authToken[0]).toMatch(/^Twilio didn't accept these keys/);
    const shape = await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: "nope", authToken: "x" } });
    expect(shape.status).toBe(400);
    expect(Object.keys(shape.body.error.fields).sort()).toEqual(["accountSid", "authToken"]);
    expect((await q("SELECT count(*)::int AS n FROM channel_accounts WHERE tenant_id = $1 AND channel = 'voice'", [s.tenantId]))[0].n).toBe(0);
  });

  it("uses the texting Twilio account's keys, copied on the server (the token never goes to the browser)", async () => {
    const s = await salon();
    const none = await call(h, "PUT", "/channels/voice", { token: s.token, body: { reuseSms: true } });
    expect(none.status).toBe(400);
    expect(none.body.error.code).toBe("VALIDATION_ERROR");
    const sid = SID();
    await call(h, "PUT", "/channels/sms", { token: s.token, body: { channel: "sms", provider: "twilio", accountSid: sid, authToken: OTHER_TOKEN, from: "+16475550123" } });
    const st = await call(h, "GET", "/channels/voice", { token: s.token });
    expect(st.body).toMatchObject({ canReuseSms: true, connected: false });
    const both = await call(h, "PUT", "/channels/voice", { token: s.token, body: { reuseSms: true, authToken: TOKEN } });
    expect(both.status).toBe(400);
    const r = await call(h, "PUT", "/channels/voice", { token: s.token, body: { reuseSms: true } });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ connected: true, sameAsSms: true, account: `AC…${sid.slice(-4)}` });
    noToken(st.body, r.body, await q("SELECT diff FROM audit_logs WHERE tenant_id = $1", [s.tenantId]));
  });

  it("adds a number from the salon's own account: checked in Twilio, its SID kept, the webhook URL shown, audited", async () => {
    const s = await connected();
    const e164 = uniqueNumber();
    const r = await add(s.token, { e164, agentId: s.agentId });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ e164, provider: "twilio", mode: "ai_always", status: "active", agent: { id: s.agentId }, webhookUrl: "http://localhost:4100/api/v1/twilio/incoming" });
    const [row] = await q("SELECT own_account, provider_sid FROM phone_numbers WHERE e164 = $1", [e164]);
    expect(row).toEqual({ own_account: true, provider_sid: expect.stringMatching(/^PN[0-9a-f]{32}$/) });
    expect((await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'phone_number.add'", [s.tenantId])).length).toBe(1);
    expect((await call(h, "GET", "/channels/voice", { token: s.token })).body.numbers).toEqual([
      { id: r.body.id, e164, mode: "ai_always", status: "active", createdAt: expect.any(String), agent: { id: s.agentId, name: "Maya" } },
    ]);
    // Again: already the salon's.
    expect((await add(s.token, { e164, agentId: s.agentId })).body.error.fields.e164).toEqual(["This number is already one of the salon's numbers"]);
  });

  it("needs the account connected, the number in it, and the receptionist rules of any number", async () => {
    const plain = await salon();
    const no = await add(plain.token, { e164: uniqueNumber(), agentId: plain.agentId });
    expect(no.status).toBe(400);
    expect(no.body.error.code).toBe("VOICE_NOT_CONNECTED");
    const s = await connected();
    const missing = await add(s.token, { e164: "+14375559999", agentId: s.agentId });
    expect(missing.status).toBe(400);
    expect(missing.body.error.fields.e164[0]).toMatch(/^This number isn't in your Twilio account/);
    const noAgent = await add(s.token, { e164: uniqueNumber(), agentId: null });
    expect(noAgent.status).toBe(400);
    expect(noAgent.body.error.fields).toEqual({ agentId: ["Pick a receptionist to answer calls"] });
    expect((await add(s.token, { e164: "416-555" })).status).toBe(400);
  });

  it("a number already connected to another salon: refused, without saying which salon", async () => {
    const a = await connected();
    const b = await connected();
    const e164 = uniqueNumber();
    expect((await add(a.token, { e164, agentId: a.agentId })).status).toBe(201);
    const r = await add(b.token, { e164, agentId: b.agentId });
    expect(r.status).toBe(409);
    expect(r.body.error).toMatchObject({ code: "NUMBER_TAKEN", message: "This number is already connected to another salon. If it's yours, contact support." });
    expect(JSON.stringify(r.body)).not.toContain(a.tenantId);
    // A number the platform set up for another salon too.
    const seeded = uniqueNumber();
    await q("INSERT INTO phone_numbers (tenant_id, provider, e164) VALUES ($1, 'twilio', $2)", [a.tenantId, seeded]);
    expect((await add(b.token, { e164: seeded, agentId: b.agentId })).body.error.code).toBe("NUMBER_TAKEN");
  });

  it("removes only numbers the salon added; another salon's is not found; removed, it can be added again", async () => {
    const a = await connected();
    const b = await connected();
    const e164 = uniqueNumber();
    const id = (await add(a.token, { e164, agentId: a.agentId })).body.id as string;
    const seeded = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164) VALUES ($1, 'twilio', $2) RETURNING id", [a.tenantId, uniqueNumber()]))[0].id as string;
    expect((await call(h, "DELETE", `/phone-numbers/${seeded}`, { token: a.token })).body.error.code).toBe("NUMBER_NOT_OWN");
    expect((await call(h, "DELETE", `/phone-numbers/${id}`, { token: b.token })).status).toBe(404);
    const r = await call(h, "DELETE", `/phone-numbers/${id}`, { token: a.token });
    expect(r.status).toBe(200);
    expect(await q("SELECT id FROM phone_numbers WHERE e164 = $1", [e164])).toEqual([]);
    expect((await q("SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'phone_number.remove'", [a.tenantId])).length).toBe(1);
    expect((await add(b.token, { e164, agentId: b.agentId })).status).toBe(201);
  });

  it("decision: no disconnecting or swapping accounts while its numbers remain; a new token for the same account is fine", async () => {
    const s = await connected();
    const id = (await add(s.token, { e164: uniqueNumber(), agentId: s.agentId })).body.id as string;
    const off = await call(h, "DELETE", "/channels/voice", { token: s.token });
    expect([off.status, off.body.error.code]).toEqual([409, "VOICE_NUMBERS_IN_USE"]);
    const swap = await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: SID(), authToken: TOKEN } });
    expect([swap.status, swap.body.error.code]).toEqual([409, "VOICE_NUMBERS_IN_USE"]);
    expect((await call(h, "PUT", "/channels/voice", { token: s.token, body: { accountSid: s.sid, authToken: OTHER_TOKEN } })).status).toBe(200);
    await call(h, "DELETE", `/phone-numbers/${id}`, { token: s.token });
    expect((await call(h, "DELETE", "/channels/voice", { token: s.token })).status).toBe(200);
    expect((await call(h, "GET", "/channels/voice", { token: s.token })).body.connected).toBe(false);
    expect((await call(h, "DELETE", "/channels/voice", { token: s.token })).status).toBe(404);
  });

  it("settings.manage only (impersonation is refused: admin-impersonation-routes.spec covers every route)", async () => {
    const s = await connected();
    for (const role of ["manager", "receptionist", "staff"]) {
      const m = await joinAs(h, s.token, role);
      const r = await call(h, "GET", "/channels/voice", { token: m.token });
      const allowed = r.status === 200;
      expect([role, allowed]).toEqual([role, role === "manager"]);
      for (const [method, url, body] of [
        ["PUT", "/channels/voice", { accountSid: SID(), authToken: TOKEN }],
        ["POST", "/phone-numbers", { e164: uniqueNumber(), agentId: s.agentId }],
        ["POST", "/channels/voice/test-call", { to: "+14165550100", numberId: s.agentId }],
      ] as const)
        if (!allowed) expect([role, method, url, (await call(h, method, url, { token: m.token, body })).status]).toEqual([role, method, url, 403]);
    }
  });

  it("another salon's account, numbers and test calls are out of reach", async () => {
    const a = await connected();
    const b = await connected();
    const id = (await add(a.token, { e164: uniqueNumber(), agentId: a.agentId })).body.id as string;
    await expectIsolated(h, b.token, [
      { method: "DELETE", url: `/phone-numbers/${id}` },
      { method: "PATCH", url: `/phone-numbers/${id}`, body: { mode: "ai_always" } },
      { method: "POST", url: "/channels/voice/test-call", body: { to: "+14165550100", numberId: id } },
    ]);
    // B sees only its own state: none of A's numbers.
    expect((await call(h, "GET", "/channels/voice", { token: b.token })).body.numbers).toEqual([]);
  });
});

describe("the owner's test call", () => {
  it("rings the owner's phone from the salon's own number through the salon's own account; audited; the profile phone is the default", async () => {
    const s = await connected();
    const e164 = uniqueNumber();
    const id = (await add(s.token, { e164, agentId: s.agentId })).body.id as string;
    await q("UPDATE users SET phone = '+14165550142' WHERE email = $1", [s.email]);
    expect((await call(h, "GET", "/channels/voice", { token: s.token })).body.myPhone).toBe("+14165550142");
    const r = await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550142", numberId: id } });
    expect(r.status).toBe(202);
    expect(r.body).toEqual({ callId: expect.any(String), from: e164, to: "+14165550142", status: "calling" });
    const placed = (await sent(s.sid)).filter((c) => c.method === "Calls");
    expect(placed).toHaveLength(1);
    expect(placed[0]!.body).toMatchObject({
      To: "+14165550142",
      From: e164,
      Url: `http://localhost:4100/api/v1/twilio/test-call?tenant=${s.tenantId}&call=${r.body.callId}`,
      StatusCallback: `http://localhost:4100/api/v1/twilio/test-call-status?tenant=${s.tenantId}&call=${r.body.callId}`,
    });
    const [c] = await q("SELECT direction, provider, status, from_e164, to_e164, provider_call_sid, agent_id FROM calls WHERE id = $1", [r.body.callId]);
    expect(c).toEqual({ direction: "outbound", provider: "twilio", status: "ringing", from_e164: e164, to_e164: "+14165550142", provider_call_sid: expect.stringMatching(/^CA/), agent_id: s.agentId });
    const audits = await q("SELECT entity_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'voice.test_call'", [s.tenantId]);
    expect(audits).toEqual([{ entity_id: r.body.callId, diff: { from: e164, to: "+14165550142" } }]);
    noToken(r.body, audits, placed);
  });

  it("clear errors: no account, a number not the salon's own or not active, Twilio's refusal (its words, no keys)", async () => {
    const plain = await salon();
    const seededPlain = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [plain.tenantId, uniqueNumber(), plain.agentId]))[0].id as string;
    const none = await call(h, "POST", "/channels/voice/test-call", { token: plain.token, body: { to: "+14165550100", numberId: seededPlain } });
    expect([none.status, none.body.error.code]).toEqual([400, "VOICE_NOT_CONNECTED"]);

    const s = await connected();
    const seeded = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id) VALUES ($1, 'twilio', $2, $3) RETURNING id", [s.tenantId, uniqueNumber(), s.agentId]))[0].id as string;
    expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550100", numberId: seeded } })).body.error.fields.numberId[0]).toMatch(/^Test calls go out from one of the numbers you added/);
    const e164 = uniqueNumber();
    const id = (await add(s.token, { e164, agentId: s.agentId })).body.id as string;
    await q("UPDATE phone_numbers SET status = 'inactive' WHERE id = $1", [id]);
    expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550100", numberId: id } })).body.error.fields.numberId).toEqual(["This number isn't active"]);
    await q("UPDATE phone_numbers SET status = 'active' WHERE id = $1", [id]);
    expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: e164, numberId: id } })).body.error.fields.to).toEqual(["Use your own phone, not one of the salon's numbers"]);
    expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "416", numberId: id } })).status).toBe(400);

    const refused = await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165559999", numberId: id } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatchObject({ code: "CHANNEL_REJECTED", message: "Twilio didn't place the call: The 'To' number +14165559999 is not a valid phone number. (Twilio 21211)" });
    noToken(refused.body);
    expect(await q("SELECT status, end_reason FROM calls WHERE tenant_id = $1 AND to_e164 = '+14165559999'", [s.tenantId])).toEqual([
      { status: "failed", end_reason: "failed: The 'To' number +14165559999 is not a valid phone number. (Twilio 21211)" },
    ]);
  });

  it("3 per 10 minutes per salon; a refused request doesn't count; another salon has its own allowance", async () => {
    const s = await connected();
    const id = (await add(s.token, { e164: uniqueNumber(), agentId: s.agentId })).body.id as string;
    expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "416", numberId: id } })).status).toBe(400);
    for (let i = 0; i < 3; i++) expect((await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550100", numberId: id } })).status).toBe(202);
    const fourth = await call(h, "POST", "/channels/voice/test-call", { token: s.token, body: { to: "+14165550100", numberId: id } });
    expect(fourth.status).toBe(429);
    expect(fourth.body.error.code).toBe("RATE_LIMITED");
    expect((await sent(s.sid)).filter((c) => c.method === "Calls")).toHaveLength(3);
    const other = await connected();
    const oid = (await add(other.token, { e164: uniqueNumber(), agentId: other.agentId })).body.id as string;
    expect((await call(h, "POST", "/channels/voice/test-call", { token: other.token, body: { to: "+14165550100", numberId: oid } })).status).toBe(202);
  });
});
