// Phase 18A: voice.dial with a salon's own Twilio account, on a real Postgres (RLS). A call from one of the salon's own
// numbers (phone_numbers.own_account) is placed, and read back by the sweep, with the salon's keys (channel_accounts,
// channel voice, encrypted with ENCRYPTION_KEY); the salon's own number is used before a platform one; a call from a
// platform number uses the platform's keys as before; no account for the number: the attempt fails with why.
import { createPrisma, type PrismaClient } from "@salon/db";
import type { Fetch } from "@salon/channels";
import { encrypt } from "@salon/server-kit";
import { type DialDeps, dialDue, STALE_DIALING_MS } from "../src/voice/dial";
import { NO_PLATFORM_TWILIO, NO_SALON_TWILIO } from "../src/voice/twilio-account";

const KEY = Buffer.alloc(32, 5).toString("base64");
const OWN = { accountSid: `AC${"c".repeat(32)}`, authToken: "d".repeat(32) };
const PLATFORM = { accountSid: "ACplatform", authToken: "platform-token" };
// 12:00 in Toronto.
const NOW = new Date("2026-12-08T17:00:00Z");
const base = 1_000_000 + (Date.now() % 8_000_000);
const num = (i: number) => `+1647${String(base + i).padStart(7, "0")}`;

let admin: PrismaClient;
let app: PrismaClient;
const made: string[] = [];
let requests: Array<{ url: string; method: string; auth: string; body: string }> = [];
const fetchImpl: Fetch = async (url, init) => {
  requests.push({ url, method: init?.method ?? "POST", auth: Buffer.from((init?.headers?.authorization ?? "").replace(/^Basic /, ""), "base64").toString(), body: init?.body ?? "" });
  if (init?.method === "GET") return { ok: true, status: 200, text: async () => JSON.stringify({ sid: url.split("/Calls/")[1]?.replace(/\.json$/, ""), status: "completed", duration: "12", answered_by: null }) };
  return { ok: true, status: 201, text: async () => JSON.stringify({ sid: `CA${Date.now().toString(16)}${requests.length}`.padEnd(34, "0"), status: "queued" }) };
};
const deps = (env: Partial<DialDeps["env"]> = {}): DialDeps => ({
  prisma: app,
  fetch: fetchImpl,
  now: () => NOW,
  env: { VOICE_PUBLIC_URL: "https://voice.salon.test", TWILIO_ACCOUNT_SID: PLATFORM.accountSid, TWILIO_AUTH_TOKEN: PLATFORM.authToken, TWILIO_MACHINE_DETECTION: "Enable", TWILIO_MACHINE_DETECTION_TIMEOUT: 3, VOICE_TENANT_CONCURRENCY: 2, ENCRYPTION_KEY: KEY, ...env },
});

/** A salon in Toronto with a live receptionist, its numbers (own and platform, oldest first), maybe its own account, and one client. */
async function salon(name: string, numbers: Array<{ e164: string; own: boolean }>, account: boolean) {
  const tenant = await admin.tenant.create({ data: { name, slug: `own-dial-${name}-${Date.now().toString(36)}`, country: "CA", timezone: "America/Toronto", currency: "CAD", status: "active" } });
  made.push(tenant.id);
  const agent = await admin.agent.create({ data: { tenantId: tenant.id, name: "Dialler", status: "live" } });
  let at = Date.parse("2026-01-01T00:00:00Z");
  const ids: Record<string, string> = {};
  for (const n of numbers)
    ids[n.e164] = (await admin.phoneNumber.create({ data: { tenantId: tenant.id, provider: "twilio", e164: n.e164, agentId: agent.id, ownAccount: n.own, createdAt: new Date((at += 60_000)) } })).id;
  if (account)
    await admin.channelAccount.create({ data: { tenantId: tenant.id, channel: "voice", status: "connected", configEnc: encrypt(KEY, JSON.stringify({ channel: "voice", provider: "twilio", ...OWN, friendlyName: name })) } });
  const client = await admin.client.create({ data: { tenantId: tenant.id, firstName: name, phoneE164: num(900 + Math.floor(Math.random() * 99)) } });
  return { tenantId: tenant.id, clientId: client.id, agentId: agent.id, numberIds: ids };
}
const queue = async (s: { tenantId: string; clientId: string }) =>
  (await admin.outboundCall.create({ data: { tenantId: s.tenantId, clientId: s.clientId, reason: "REMINDER", source: "manual", scheduledAt: new Date("2026-01-01T00:00:00Z") } })).id;
const row = (id: string) => admin.outboundCall.findUniqueOrThrow({ where: { id }, include: { call: true } });
const auth = (a: { accountSid: string; authToken: string }) => `${a.accountSid}:${a.authToken}`;

beforeAll(() => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 4 });
});
afterAll(() => Promise.all([admin.$disconnect(), app.$disconnect()]));
beforeEach(() => {
  requests = [];
});
// The other dialer suites run at the same time on the same database: nothing of these salons is left to dial or sweep.
afterEach(async () => {
  await admin.outboundCall.deleteMany({ where: { tenantId: { in: made } } });
  await admin.call.deleteMany({ where: { tenantId: { in: made } } });
});

describe("voice.dial with the salon's own Twilio", () => {
  it("places the call from the salon's own number with the salon's keys (its own number before an older platform one)", async () => {
    const own = num(1);
    const s = await salon("own", [{ e164: num(2), own: false }, { e164: own, own: true }], true);
    const id = await queue(s);
    await dialDue(deps());
    const r = await row(id);
    expect(r).toMatchObject({ status: "dialing", call: { fromE164: own, phoneNumberId: s.numberIds[own] } });
    const mine = requests.filter((q) => q.body.includes(encodeURIComponent(own)));
    expect(mine).toHaveLength(1);
    expect(mine[0]!.url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${OWN.accountSid}/Calls.json`);
    expect(mine[0]!.auth).toBe(auth(OWN));
  });

  it("a salon on the platform's numbers only: the platform's keys, as before", async () => {
    const plat = num(3);
    const s = await salon("plat", [{ e164: plat, own: false }], true);
    const id = await queue(s);
    await dialDue(deps());
    expect(await row(id)).toMatchObject({ status: "dialing", call: { fromE164: plat } });
    const mine = requests.filter((q) => q.body.includes(encodeURIComponent(plat)));
    expect(mine.map((q) => [q.url, q.auth])).toEqual([[`https://api.twilio.com/2010-04-01/Accounts/${PLATFORM.accountSid}/Calls.json`, auth(PLATFORM)]]);
  });

  it("no account for the number: the attempt fails with why (the salon's not readable; the platform's not set, today's words)", async () => {
    const noAcct = await salon("noacct", [{ e164: num(4), own: true }], false);
    const a = await queue(noAcct);
    // The salon's account is there, but this worker can't read it (no ENCRYPTION_KEY).
    const keyless = await salon("keyless", [{ e164: num(5), own: true }], true);
    const b = await queue(keyless);
    const plat = await salon("noenv", [{ e164: num(6), own: false }], false);
    const c = await queue(plat);
    await dialDue(deps({ ENCRYPTION_KEY: undefined, TWILIO_ACCOUNT_SID: "", TWILIO_AUTH_TOKEN: "" }));
    expect(await row(a)).toMatchObject({ status: "failed", statusReason: `Twilio: ${NO_SALON_TWILIO}` });
    expect(await row(b)).toMatchObject({ status: "failed", statusReason: `Twilio: ${NO_SALON_TWILIO}` });
    expect(await row(c)).toMatchObject({ status: "failed", statusReason: `Twilio: ${NO_PLATFORM_TWILIO}` });
    expect(requests.filter((q) => [num(4), num(5), num(6)].some((e) => q.body.includes(encodeURIComponent(e))))).toEqual([]);
  });

  it("the sweep reads a stuck call back from the account it was placed with", async () => {
    const own = num(7);
    const s = await salon("sweep", [{ e164: own, own: true }], true);
    const id = await queue(s);
    const sid = `CA${"e".repeat(32)}`;
    // The account is kept on the call when it is placed (calls.own_account, Phase 18 review), as the dialler does.
    const call = await admin.call.create({ data: { tenantId: s.tenantId, agentId: s.agentId, phoneNumberId: s.numberIds[own]!, ownAccount: true, direction: "outbound", fromE164: own, toE164: "+14165550100", provider: "twilio", providerCallSid: sid, status: "ringing", startedAt: NOW } });
    await admin.outboundCall.update({ where: { id }, data: { status: "dialing", attempts: 1, callId: call.id, claimedAt: new Date(NOW.getTime() - STALE_DIALING_MS - 60_000) } });
    await dialDue(deps());
    const read = requests.filter((q) => q.method === "GET" && q.url.includes(sid));
    expect(read.map((q) => [q.url, q.auth])).toEqual([[`https://api.twilio.com/2010-04-01/Accounts/${OWN.accountSid}/Calls/${sid}.json`, auth(OWN)]]);
    expect(await row(id)).toMatchObject({ status: "completed" });
  });

  it("Phase 18 review: a placed call keeps its account on the call; the number removed mid-call, the sweep still reads it back from the salon's account", async () => {
    const own = num(8);
    const s = await salon("removed", [{ e164: own, own: true }], true);
    const id = await queue(s);
    await dialDue(deps());
    const placed = await row(id);
    expect(placed).toMatchObject({ status: "dialing", call: { fromE164: own, phoneNumberId: s.numberIds[own], ownAccount: true } });
    const sid = placed.call!.providerCallSid!;
    // The owner removes the number while the call is going (the row is deleted; the call's phone_number_id goes NULL).
    await admin.phoneNumber.delete({ where: { id: s.numberIds[own]! } });
    expect((await row(id)).call).toMatchObject({ phoneNumberId: null, ownAccount: true });
    await admin.outboundCall.update({ where: { id }, data: { claimedAt: new Date(NOW.getTime() - STALE_DIALING_MS - 60_000) } });
    requests = [];
    await dialDue(deps());
    const read = requests.filter((q) => q.method === "GET" && q.url.includes(sid));
    expect(read.map((q) => [q.url, q.auth])).toEqual([[`https://api.twilio.com/2010-04-01/Accounts/${OWN.accountSid}/Calls/${sid}.json`, auth(OWN)]]);
    expect(await row(id)).toMatchObject({ status: "completed" });
    expect(requests.filter((q) => q.auth === auth(PLATFORM))).toEqual([]);
  });

  it("Phase 18 review: an unplaced call (no CallSid) on a removed own number is looked for in the salon's account, never re-dialled on the platform's", async () => {
    const own = num(9);
    const s = await salon("lookfor", [{ e164: own, own: true }], true);
    const id = await queue(s);
    const call = await admin.call.create({ data: { tenantId: s.tenantId, agentId: s.agentId, phoneNumberId: s.numberIds[own]!, ownAccount: true, direction: "outbound", fromE164: own, toE164: "+14165550100", provider: "twilio", status: "ringing", startedAt: NOW } });
    await admin.outboundCall.update({ where: { id }, data: { status: "dialing", attempts: 1, callId: call.id, claimedAt: new Date(NOW.getTime() - STALE_DIALING_MS - 60_000) } });
    await admin.phoneNumber.delete({ where: { id: s.numberIds[own]! } });
    await dialDue(deps());
    const looked = requests.filter((q) => q.method === "GET" && q.url.includes("/Calls.json"));
    expect(looked.length).toBeGreaterThan(0);
    for (const q of looked) {
      expect(q.url.startsWith(`https://api.twilio.com/2010-04-01/Accounts/${OWN.accountSid}/Calls.json`)).toBe(true);
      expect(q.auth).toBe(auth(OWN));
    }
    expect(requests.filter((q) => q.auth === auth(PLATFORM))).toEqual([]);
  });

  it("Phase 18 review: a call from a platform number is kept on the platform's account", async () => {
    const plat = num(10);
    const s = await salon("platkeep", [{ e164: plat, own: false }], true);
    const id = await queue(s);
    await dialDue(deps());
    expect(await row(id)).toMatchObject({ status: "dialing", call: { fromE164: plat, ownAccount: false } });
  });
});
