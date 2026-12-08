// Phase 17 tenant-isolation suite, the voice service (SECURITY.md "Tenant isolation"). On the real database (RLS) as
// app_user: a call to salon A is about salon A only, even when the caller is a client of salon B with a booking and a
// past call there; an outbound call can't name another salon's client; and the tools the model calls always run as the
// call's own salon and call (the envelope comes from the call, never from the model's arguments; the API then reads
// the salon from the call row, apps/api/test/isolation-voice-tools.spec.ts).
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createPrisma, DEMO, type PrismaClient, withTenant } from "@salon/db";
import { buildMemoryContext } from "../src/calls/customer-memory";
import type { CallContext } from "../src/calls/incoming-calls";
import { callFacts } from "../src/calls/receptionist";
import { remoteCallTools } from "../src/calls/remote-tools";

const A = DEMO.glow.id;
const B = DEMO.urban.id;
const CALLER = `+1416555${String(Date.now() % 10_000).padStart(4, "0")}`;
let admin: PrismaClient;
let app: PrismaClient;
let bClient: string;
const made: { clients: string[]; calls: string[]; appts: string[] } = { clients: [], calls: [], appts: [] };

const ctx = (over: Partial<CallContext>): CallContext => ({
  tenantId: A,
  callId: "00000000-0000-4000-8000-000000000001",
  provider: "twilio",
  callerE164: CALLER,
  calledE164: "+15145550700",
  providerCallSid: null,
  agent: { id: "a", name: "Aria", voice: null, language: "en", persona: null, greeting: null, enabledTools: [], transferNumber: null, vadConfig: {} },
  finish: async () => undefined,
  ...over,
});

beforeAll(async () => {
  admin = createPrisma({ url: process.env.TEST_ADMIN_URL!, poolMax: 2 });
  app = createPrisma({ url: process.env.TEST_DATABASE_URL!, poolMax: 2 });
  // The caller is B's client "Bea Only-at-B", with an upcoming booking and a past call at B.
  const c = await admin.client.create({ data: { tenantId: B, firstName: "Bea", lastName: "Only-at-B", phoneE164: CALLER } });
  bClient = c.id;
  made.clients.push(c.id);
  const branch = await admin.branch.findFirstOrThrow({ where: { tenantId: B } });
  const ap = await admin.appointment.create({ data: { tenantId: B, branchId: branch.id, clientId: c.id, startsAt: new Date(Date.now() + 3 * 86_400_000), endsAt: new Date(Date.now() + 3 * 86_400_000 + 3_600_000), status: "confirmed", source: "phone", refCode: `ISO${Date.now() % 100000}` } });
  made.appts.push(ap.id);
  const call = await admin.call.create({ data: { tenantId: B, direction: "inbound", fromE164: CALLER, toE164: "+15145550799", provider: "twilio", providerCallSid: `CAiso${Date.now()}`, status: "completed", clientId: c.id, createdAt: new Date(Date.now() - 86_400_000) } });
  made.calls.push(call.id);
});
afterAll(async () => {
  await admin.call.deleteMany({ where: { id: { in: made.calls } } });
  await admin.appointment.deleteMany({ where: { id: { in: made.appts } } });
  await admin.client.deleteMany({ where: { id: { in: made.clients } } });
  await admin.$disconnect();
  await app.$disconnect();
});

describe("voice service: a call to salon A is about salon A only", () => {
  it("the caller known only at B is a stranger on A's call: no name, booking or memory of B", async () => {
    const atA = await callFacts(app, ctx({ tenantId: A }));
    const text = JSON.stringify(atA);
    expect(text).not.toContain("Only-at-B");
    expect(text).not.toContain(bClient);
    // Control: the same caller on B's call is known.
    const atB = await callFacts(app, ctx({ tenantId: B }));
    expect(JSON.stringify(atB)).toContain("Bea");
  });

  it("memory is read only inside the call's salon: A's scope with B's client id finds nothing", async () => {
    expect(await withTenant(app, A, (tx) => buildMemoryContext(tx, A, bClient))).toBeNull();
    // Even naming B as the salon inside A's transaction: row-level security answers for A.
    expect(await withTenant(app, A, (tx) => buildMemoryContext(tx, B, bClient))).toBeNull();
  });

  it("an outbound call of A naming B's client knows nothing of them", async () => {
    const out = await callFacts(app, ctx({ tenantId: A, outbound: { id: "00000000-0000-4000-8000-0000000000cc", clientId: bClient, reason: "REMINDER", refType: null, refId: null } }));
    expect(JSON.stringify(out)).not.toContain("Only-at-B");
  });
});

describe("voice service: the model's tool calls run as the call's own salon and call", () => {
  let server: Server;
  let base = "";
  const seen: Array<{ tenantId: string; callId: string; tool: string; args: Record<string, unknown> }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => (raw += String(c)));
      req.on("end", () => {
        seen.push(JSON.parse(raw));
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ success: false, message: "refused" }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it("salon and call ids in the model's arguments never replace the call's own", async () => {
    const callId = "00000000-0000-4000-8000-0000000000aa";
    const tools = remoteCallTools({ apiUrl: base, token: "t".repeat(40), tenantId: A, callId });
    await tools.run("my_appointments", { tenantId: B, callId: "00000000-0000-4000-8000-0000000000bb", tenant_id: B }, null);
    await tools.run("cancel_appointment", { ref: "ISO123", tenantId: B }, null);
    expect(seen.map((s) => [s.tenantId, s.callId])).toEqual([
      [A, callId],
      [A, callId],
    ]);
    // The arguments go as the model wrote them; the API refuses the extra fields (strict tool schemas).
    expect(seen[0]!.args).toMatchObject({ tenantId: B });
  });
});
