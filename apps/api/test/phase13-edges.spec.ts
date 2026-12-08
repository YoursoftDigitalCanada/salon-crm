// Phase 13 edge cases (QA): the corners of calls, phone numbers, receptionists and the knowledge base that the
// developer's own specs (calls, phone-numbers, agents-crud, knowledge-faqs) don't reach: another salon's ids on every
// route, every route signed out, the front desk and staff, permission overrides, field bounds, "Call with AI" corner
// cases, paging and the salon's days around midnight and daylight-saving changes, signed recording links, and what a
// receptionist's removal leaves its numbers in.
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STORAGE, type StorageProvider } from "../src/modules/storage/storage.provider";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-p13-edges-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir, VOICE_INTERNAL_TOKEN: "qa-voice-internal-token-0123456789abcdef", VOICE_PUBLIC_URL: "http://voice.test" });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const uniqueNumber = () => `+1905${String(process.pid % 1000).padStart(3, "0")}${String(Date.now() % 1000).padStart(3, "0")}${++n % 10}`;

async function salon(timezone = "Asia/Kolkata") {
  const o = await register(h, { timezone });
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  const clientId = (await q("INSERT INTO clients (tenant_id, first_name, last_name, phone_e164) VALUES ($1, 'Priya', 'Shah', '+919800000001') RETURNING id", [tenantId]))[0].id as string;
  const e164 = uniqueNumber();
  const numberId = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode) VALUES ($1, 'twilio', $2, $3, 'ai_always') RETURNING id", [tenantId, e164, agentId]))[0].id as string;
  const faqId = (await q("INSERT INTO faq_entries (tenant_id, question, answer) VALUES ($1, 'Open Sunday?', 'Yes, 10 to 6') RETURNING id", [tenantId]))[0].id as string;
  return { ...o, tenantId, agentId, clientId, e164, numberId, faqId };
}
type Salon = Awaited<ReturnType<typeof salon>>;

async function addCall(s: Salon, over: { createdAt?: string; clientId?: string | null; agentId?: string; from?: string } = {}) {
  const [row] = await q(
    `INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, status, client_id, created_at, started_at, duration_s)
     VALUES ($1, $2, 'inbound', $3, '+14165550100', 'twilio', 'completed', $4, $5, $5, 30) RETURNING id`,
    [s.tenantId, over.agentId ?? s.agentId, over.from ?? "+919800000001", over.clientId === undefined ? s.clientId : over.clientId, over.createdAt ?? new Date().toISOString()],
  );
  return row.id as string;
}
const ids = async (s: Salon, query: string) => {
  const r = await call(h, "GET", `/calls${query}`, { token: s.token });
  expect([query, r.status]).toEqual([query, 200]);
  return r.body.data.map((c: { id: string }) => c.id) as string[];
};
const membershipOf = async (email: string) => (await q("SELECT m.id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [email]))[0].id as string;

/** Every id-bearing route of the Phase 13 modules (and Phase 12's test call), with a body that would be valid. */
function idRoutes(s: Salon, callId: string) {
  return [
    { method: "GET" as const, url: `/calls/${callId}` },
    { method: "GET" as const, url: `/clients/${s.clientId}/calls` },
    { method: "POST" as const, url: `/clients/${s.clientId}/outbound-calls`, body: { reason: "FEEDBACK" } },
    { method: "GET" as const, url: `/agents/${s.agentId}` },
    { method: "PATCH" as const, url: `/agents/${s.agentId}`, body: { name: "Taken" } },
    { method: "POST" as const, url: `/agents/${s.agentId}/test-call` },
    { method: "PATCH" as const, url: `/phone-numbers/${s.numberId}`, body: { mode: "after_hours" } },
    { method: "PATCH" as const, url: `/kb/faqs/${s.faqId}`, body: { answer: "Closed" } },
    { method: "DELETE" as const, url: `/kb/faqs/${s.faqId}` },
    { method: "DELETE" as const, url: `/agents/${s.agentId}` },
  ];
}

describe("phase 13 edge cases", () => {
  describe("another salon", () => {
    it("gets 404 on every id-bearing route (GET, PATCH, DELETE, POST), and changes nothing", async () => {
      const s = await salon();
      const outsider = await salon();
      const callId = await addCall(s);
      await expectIsolated(h, outsider.token, idRoutes(s, callId));
      expect(await q("SELECT name, deleted_at FROM agents WHERE id = $1", [s.agentId])).toEqual([{ name: "Maya", deleted_at: null }]);
      expect(await q("SELECT mode, agent_id FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "ai_always", agent_id: s.agentId }]);
      expect(await q("SELECT answer, deleted_at FROM faq_entries WHERE id = $1", [s.faqId])).toEqual([{ answer: "Yes, 10 to 6", deleted_at: null }]);
      expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id IN ($1, $2)", [s.tenantId, outsider.tenantId])).toEqual([{ n: 0 }]);
      expect(await q("SELECT count(*)::int AS n FROM calls WHERE tenant_id IN ($1, $2)", [s.tenantId, outsider.tenantId])).toEqual([{ n: 1 }]);
    });

    it("a clientId filter naming another salon's client finds none of that salon's calls", async () => {
      const s = await salon();
      const other = await salon();
      await addCall(other);
      await addCall(other);
      const r = await call(h, "GET", `/calls?clientId=${other.clientId}`, { token: s.token });
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ total: 0, data: [] });
    });

    it("can't point its own number at this salon's receptionist, nor pass another client in the Call with AI body", async () => {
      const s = await salon();
      const outsider = await salon();
      const r = await call(h, "PATCH", `/phone-numbers/${outsider.numberId}`, { token: outsider.token, body: { agentId: s.agentId } });
      expect(r.status).toBe(400);
      expect(r.body.error.fields.agentId).toBeDefined();
      // The body's clientId is not a field: the call is for the URL's client.
      const c = await call(h, "POST", `/clients/${outsider.clientId}/outbound-calls`, { token: outsider.token, body: { reason: "FEEDBACK", clientId: s.clientId } });
      expect(c.status).toBe(201);
      expect(await q("SELECT client_id FROM outbound_calls WHERE id = $1", [c.body.id])).toEqual([{ client_id: outsider.clientId }]);
      expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 0 }]);
    });
  });

  describe("signed recording links", () => {
    const sign = (tenantId: string, id: string, exp: number) => {
      const key = createHmac("sha256", h.env.JWT_ACCESS_SECRET).update("call-recording-links").digest();
      return createHmac("sha256", key).update(`call-recordings.${tenantId}.${id}.${exp}`).digest("base64url");
    };
    async function stored(s: Salon) {
      const callId = await addCall(s);
      const key = `private/tenants/${s.tenantId}/calls/${callId}.mp3`;
      const audio = Buffer.from(`ID3 ${s.tenantId}`);
      await h.app.get<StorageProvider>(STORAGE).upload({ key, body: audio, contentType: "audio/mpeg", contentLength: audio.length });
      const recId = (await q("INSERT INTO call_recordings (tenant_id, call_id, url, status) VALUES ($1, $2, $3, 'completed') RETURNING id", [s.tenantId, callId, key]))[0].id as string;
      const link = (await call(h, "GET", `/calls/${callId}`, { token: s.token })).body.recording.url as string;
      return { callId, recId, audio, path: link.replace("http://api.test/api/v1", "") };
    }
    const get = (path: string, token?: string) => h.app.inject({ method: "GET", url: `/api/v1${path}`, headers: token ? { authorization: `Bearer ${token}` } : {} });

    it("a link signed for salon A, opened with salon B's token, is decided by its signature alone (it plays)", async () => {
      const a = await salon();
      const b = await salon();
      const rec = await stored(a);
      // The route is public: the bearer token is ignored. Recorded as designed (a signed link is the capability).
      const r = await get(rec.path, b.token);
      expect(r.statusCode).toBe(200);
      expect(r.rawPayload.equals(rec.audio)).toBe(true);
    });

    it("is a plain 404 when re-pointed at salon B, at B's recording, expired, for a deleted call, or not a uuid", async () => {
      const a = await salon();
      const b = await salon();
      const ra = await stored(a);
      const rb = await stored(b);
      const bad = [
        ra.path.replace(/t=[^&]+/, `t=${b.tenantId}`),
        ra.path.replace(ra.recId, rb.recId),
        // Properly signed, but expired a millisecond ago.
        (() => {
          const e = Date.now() - 1;
          return `/call-recordings/${ra.recId}?t=${a.tenantId}&e=${e}&s=${sign(a.tenantId, ra.recId, e)}`;
        })(),
        // Properly signed for salon B's tenant and A's recording: still not B's.
        (() => {
          const e = Date.now() + 3_600_000;
          return `/call-recordings/${ra.recId}?t=${b.tenantId}&e=${e}&s=${sign(b.tenantId, ra.recId, e)}`;
        })(),
        `/call-recordings/${ra.recId}`,
      ];
      for (const p of bad) expect([p, (await get(p, a.token)).statusCode]).toEqual([p, 404]);
      expect((await get("/call-recordings/not-a-uuid?t=x&e=1&s=y")).statusCode).toBe(400);
      await q("UPDATE calls SET deleted_at = now() WHERE id = $1", [ra.callId]);
      expect((await get(ra.path)).statusCode).toBe(404);
    });
  });

  describe("who may do what", () => {
    it("signed out: 401 on every Phase 13 route", async () => {
      const s = await salon();
      const callId = await addCall(s);
      const routes = [
        { method: "GET" as const, url: "/calls" },
        { method: "GET" as const, url: "/agents" },
        { method: "POST" as const, url: "/agents", body: { name: "X" } },
        { method: "GET" as const, url: "/phone-numbers" },
        { method: "GET" as const, url: "/kb" },
        { method: "POST" as const, url: "/kb/sync-from-crm" },
        { method: "GET" as const, url: "/kb/faqs" },
        { method: "POST" as const, url: "/kb/faqs", body: { question: "Open late?", answer: "Until 9" } },
        ...idRoutes(s, callId),
      ];
      const got = [];
      for (const r of routes) got.push(`${r.method} ${r.url} → ${(await call(h, r.method, r.url, { body: r.body })).status}`);
      expect(got).toEqual(routes.map((r) => `${r.method} ${r.url} → 401`));
    });

    it("the front desk reads calls and queues Call with AI, and is refused every set-up route", async () => {
      const s = await salon();
      const callId = await addCall(s);
      const desk = await joinAs(h, s.token, "receptionist");
      expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: desk.token, body: { reason: "FEEDBACK" } })).status).toBe(201);
      for (const r of [
        { method: "GET" as const, url: "/calls" },
        { method: "GET" as const, url: `/calls/${callId}` },
        { method: "GET" as const, url: `/clients/${s.clientId}/calls` },
      ])
        expect([r.url, (await call(h, r.method, r.url, { token: desk.token })).status]).toEqual([r.url, 200]);
      const refused = [
        { method: "GET" as const, url: "/agents" },
        { method: "POST" as const, url: "/agents", body: { name: "X" } },
        { method: "GET" as const, url: `/agents/${s.agentId}` },
        { method: "PATCH" as const, url: `/agents/${s.agentId}`, body: { name: "X" } },
        { method: "DELETE" as const, url: `/agents/${s.agentId}` },
        { method: "POST" as const, url: `/agents/${s.agentId}/test-call` },
        { method: "GET" as const, url: "/phone-numbers" },
        { method: "PATCH" as const, url: `/phone-numbers/${s.numberId}`, body: { mode: "after_hours" } },
        { method: "GET" as const, url: "/kb" },
        { method: "POST" as const, url: "/kb/sync-from-crm" },
        { method: "GET" as const, url: "/kb/faqs" },
        { method: "POST" as const, url: "/kb/faqs", body: { question: "Open late?", answer: "Until 9" } },
        { method: "PATCH" as const, url: `/kb/faqs/${s.faqId}`, body: { answer: "Closed" } },
        { method: "DELETE" as const, url: `/kb/faqs/${s.faqId}` },
      ];
      const got = [];
      for (const r of refused) got.push(`${r.method} ${r.url} → ${(await call(h, r.method, r.url, { token: desk.token, body: r.body })).status}`);
      expect(got).toEqual(refused.map((r) => `${r.method} ${r.url} → 403`));
    });

    it("staff are refused every Phase 13 route", async () => {
      const s = await salon();
      const callId = await addCall(s);
      const staff = await joinAs(h, s.token, "staff");
      const routes = [
        { method: "GET" as const, url: "/calls" },
        { method: "GET" as const, url: "/agents" },
        { method: "GET" as const, url: "/phone-numbers" },
        { method: "GET" as const, url: "/kb" },
        { method: "POST" as const, url: "/kb/sync-from-crm" },
        { method: "GET" as const, url: "/kb/faqs" },
        ...idRoutes(s, callId),
      ];
      const got = [];
      for (const r of routes) got.push(`${r.method} ${r.url} → ${(await call(h, r.method, r.url, { token: staff.token, body: r.body })).status}`);
      expect(got).toEqual(routes.map((r) => `${r.method} ${r.url} → 403`));
    });

    it("follows permission overrides: front desk without calls.listen can't read calls but may still trigger one; staff granted calls.listen can read", async () => {
      const s = await salon();
      const desk = await joinAs(h, s.token, "receptionist");
      const staff = await joinAs(h, s.token, "staff");
      expect((await call(h, "PATCH", `/members/${await membershipOf(desk.email)}`, { token: s.token, body: { permissions: { grant: [], revoke: ["calls.listen"] } } })).status).toBe(200);
      expect((await call(h, "PATCH", `/members/${await membershipOf(staff.email)}`, { token: s.token, body: { permissions: { grant: ["calls.listen"], revoke: [] } } })).status).toBe(200);
      expect((await call(h, "GET", "/calls", { token: desk.token })).status).toBe(403);
      expect((await call(h, "GET", `/clients/${s.clientId}/calls`, { token: desk.token })).status).toBe(403);
      expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: desk.token, body: { reason: "FEEDBACK" } })).status).toBe(201);
      expect((await call(h, "GET", "/calls", { token: staff.token })).status).toBe(200);
      expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: staff.token, body: { reason: "FEEDBACK" } })).status).toBe(403);
    });
  });

  describe("phone number validation", () => {
    it("refuses a salon line that isn't E.164, and a loop onto the number itself in any mode or spelling", async () => {
      const s = await salon();
      for (const forwardTo of ["+0123456789", "+1", "+123456", "+1234567890123456", "14165550123", "+1 416 555 0123", "+1416555012a", 4165550123]) {
        const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo } });
        expect([forwardTo, r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([forwardTo, 400, ["forwardTo"]]);
      }
      for (const body of [{ forwardTo: s.e164 }, { mode: "after_hours", forwardTo: ` ${s.e164} ` }, { mode: "no_answer", forwardTo: s.e164 }]) {
        const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body });
        expect([JSON.stringify(body), r.status, r.body.error?.fields?.forwardTo]).toEqual([JSON.stringify(body), 400, ["Calls can't be put through to this same number"]]);
      }
      // Surrounding spaces are trimmed, not refused.
      const ok = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo: " +14165550123 " } });
      expect([ok.status, ok.body.forwardTo]).toEqual([200, "+14165550123"]);
    });

    it("a forwarding mode with its line cleared (\"\" or null) is refused, for each of overflow, no_answer and forward_only", async () => {
      const s = await salon();
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "overflow", forwardTo: "+14165550123" } })).status).toBe(200);
      for (const mode of ["overflow", "no_answer", "forward_only"])
        for (const forwardTo of ["", null]) {
          const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode, forwardTo } });
          expect([mode, forwardTo, r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([mode, forwardTo, 400, ["forwardTo"]]);
        }
      expect(await q("SELECT mode, forward_to FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "overflow", forward_to: "+14165550123" }]);
    });

    it("refuses a receptionist removed after the page loaded, an empty agentId, and a removed number", async () => {
      const s = await salon();
      const later = (await q("INSERT INTO agents (tenant_id, name) VALUES ($1, 'Arjun') RETURNING id", [s.tenantId]))[0].id as string;
      expect((await call(h, "DELETE", `/agents/${later}`, { token: s.token })).status).toBe(204);
      const r = await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId: later } });
      expect([r.status, r.body.error?.fields?.agentId]).toEqual([400, ["Receptionist not found"]]);
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId: "" } })).status).toBe(400);
      await q("UPDATE phone_numbers SET deleted_at = now() WHERE id = $1", [s.numberId]);
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { mode: "after_hours" } })).status).toBe(404);
      expect((await call(h, "PATCH", "/phone-numbers/not-a-uuid", { token: s.token, body: { mode: "after_hours" } })).status).toBe(400);
    });
  });

  describe("receptionist fields at their bounds", () => {
    it("reminderCallAfterHours: 1, 72 and null are kept; 0, 73, 1.5, -1 and \"4\" are refused (create and change)", async () => {
      const s = await salon();
      for (const v of [1, 72, null]) {
        const r = await call(h, "POST", "/agents", { token: s.token, body: { name: "M", reminderCallAfterHours: v } });
        expect([v, r.status, r.body.reminderCallAfterHours]).toEqual([v, 201, v]);
      }
      for (const v of [0, 73, 1.5, -1, "4"]) {
        const r = await call(h, "POST", "/agents", { token: s.token, body: { name: "M", reminderCallAfterHours: v } });
        expect([v, r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([v, 400, ["reminderCallAfterHours"]]);
        const p = await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { reminderCallAfterHours: v } });
        expect([v, p.status]).toEqual([v, 400]);
      }
      expect((await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { reminderCallAfterHours: 72 } })).body.reminderCallAfterHours).toBe(72);
      expect((await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { reminderCallAfterHours: null } })).body.reminderCallAfterHours).toBeNull();
    });

    it("name, persona and greeting at their limits", async () => {
      const s = await salon();
      const ok: Array<[Record<string, unknown>, Record<string, unknown>]> = [
        [{ name: "x".repeat(100) }, { name: "x".repeat(100) }],
        [{ name: "M", persona: "p".repeat(20) }, { persona: "p".repeat(20) }],
        [{ name: "M", persona: "   " }, { persona: null }],
        [{ name: "M", persona: "p".repeat(8000) }, { persona: "p".repeat(8000) }],
        [{ name: "M", greeting: "g".repeat(500) }, { greeting: "g".repeat(500) }],
        [{ name: "M", transferNumber: null, afterHoursMode: null }, { transferNumber: null, afterHoursMode: null }],
      ];
      for (const [body, want] of ok) {
        const r = await call(h, "POST", "/agents", { token: s.token, body });
        expect([Object.keys(body).join(), r.status]).toEqual([Object.keys(body).join(), 201]);
        expect(r.body).toMatchObject(want);
      }
      const bad: Array<[Record<string, unknown>, string]> = [
        [{ name: "   " }, "name"],
        [{ name: null }, "name"],
        [{ name: "M", persona: `${" ".repeat(10)}${"p".repeat(19)}` }, "persona"],
        [{ name: "M", persona: "p".repeat(8001) }, "persona"],
        [{ name: "M", enabledTools: "book_appointment" }, "enabledTools"],
        [{ name: "M", vadConfig: { mode: "semantic_vad", eagerness: "low", extra: 1 } }, "vadConfig"],
        [{ name: "M", vadConfig: { mode: "server_vad", silenceDurationMs: 5001 } }, "vadConfig"],
      ];
      for (const [body, field] of bad) {
        const r = await call(h, "POST", "/agents", { token: s.token, body });
        expect([field, JSON.stringify(body).slice(0, 60), r.status]).toEqual([field, JSON.stringify(body).slice(0, 60), 400]);
      }
      // Only fields the page doesn't edit: nothing to change.
      const p = await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { kind: "outbound", tenantId: "00000000-0000-4000-8000-000000000000" } });
      expect(p.status).toBe(400);
      expect((await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { name: null } })).status).toBe(400);
      expect(await q("SELECT name, kind, tenant_id FROM agents WHERE id = $1", [s.agentId])).toEqual([{ name: "Maya", kind: "receptionist", tenant_id: s.tenantId }]);
    });
  });

  describe("removing a receptionist that numbers point to", () => {
    it("is refused (409 AGENT_IN_USE) while numbers the AI answers point to it, and nothing changes", async () => {
      const s = await salon();
      const fwdE164 = uniqueNumber();
      const fwd = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode, forward_to) VALUES ($1, 'twilio', $2, $3, 'no_answer', '+14165550123') RETURNING id", [s.tenantId, fwdE164, s.agentId]))[0].id as string;
      const r = await call(h, "DELETE", `/agents/${s.agentId}`, { token: s.token });
      expect(r.status).toBe(409);
      expect(r.body.error).toMatchObject({ code: "AGENT_IN_USE", details: { numbers: [s.e164, fwdE164] } });
      expect(await q("SELECT deleted_at FROM agents WHERE id = $1", [s.agentId])).toEqual([{ deleted_at: null }]);
      expect(await q("SELECT id, mode, agent_id FROM phone_numbers WHERE id = ANY($1) ORDER BY created_at", [[s.numberId, fwd]])).toEqual([
        { id: s.numberId, mode: "ai_always", agent_id: s.agentId },
        { id: fwd, mode: "no_answer", agent_id: s.agentId },
      ]);
    });

    it("once its numbers have another receptionist it goes; a forward-only number keeps its mode without one; history still names it", async () => {
      const s = await salon();
      const other = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Arjun', 'live') RETURNING id", [s.tenantId]))[0].id as string;
      const fo = (await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, mode, forward_to) VALUES ($1, 'twilio', $2, $3, 'forward_only', '+14165550123') RETURNING id", [s.tenantId, uniqueNumber(), s.agentId]))[0].id as string;
      const callId = await addCall(s);
      expect((await call(h, "PATCH", `/phone-numbers/${s.numberId}`, { token: s.token, body: { agentId: other } })).status).toBe(200);
      expect((await call(h, "DELETE", `/agents/${s.agentId}`, { token: s.token })).status).toBe(204);
      expect(await q("SELECT mode, agent_id FROM phone_numbers WHERE id = $1", [fo])).toEqual([{ mode: "forward_only", agent_id: null }]);
      expect(await q("SELECT mode, agent_id FROM phone_numbers WHERE id = $1", [s.numberId])).toEqual([{ mode: "ai_always", agent_id: other }]);
      expect((await call(h, "GET", `/calls/${callId}`, { token: s.token })).body.agent).toEqual({ id: s.agentId, name: "Maya" });
    });

    it("the audit's numbersFreed counts only the salon's live numbers, not ones already removed", async () => {
      const s = await salon();
      await q("UPDATE phone_numbers SET mode = 'forward_only', forward_to = '+14165550123' WHERE id = $1", [s.numberId]);
      await q("INSERT INTO phone_numbers (tenant_id, provider, e164, agent_id, deleted_at) VALUES ($1, 'twilio', $2, $3, now())", [s.tenantId, uniqueNumber(), s.agentId]);
      expect((await call(h, "DELETE", `/agents/${s.agentId}`, { token: s.token })).status).toBe(204);
      expect(await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.delete'", [s.tenantId])).toEqual([{ diff: { name: "Maya", numbersFreed: 1 } }]);
    });

    it("pausing (or drafting) a receptionist that answers a number is refused, as deleting it is", async () => {
      const s = await salon();
      for (const status of ["paused", "draft"]) {
        const r = await call(h, "PATCH", `/agents/${s.agentId}`, { token: s.token, body: { status } });
        expect([status, r.status]).toEqual([status, 409]);
      }
      expect(await q("SELECT status FROM agents WHERE id = $1", [s.agentId])).toEqual([{ status: "live" }]);
    });
  });

  describe("FAQ bounds", () => {
    it("empty, blank and oversized questions and answers are refused; the exact limits (300, 2000) are kept", async () => {
      const s = await salon();
      const bad: Array<[unknown, string]> = [
        [{ question: "", answer: "Hello there" }, "question"],
        [{ question: "      ", answer: "Hello there" }, "question"],
        [{ question: "q".repeat(301), answer: "Hello there" }, "question"],
        [{ question: "Open Sunday?", answer: "" }, "answer"],
        [{ question: "Open Sunday?", answer: "  \n\t  " }, "answer"],
        [{ question: "Open Sunday?", answer: "a".repeat(2001) }, "answer"],
        [{ question: "Open Sunday?" }, "answer"],
        [{ answer: "Hello there" }, "question"],
        [{ question: "Open Sunday?", answer: null }, "answer"],
      ];
      for (const [body, field] of bad) {
        const r = await call(h, "POST", "/kb/faqs", { token: s.token, body });
        expect([JSON.stringify(body).slice(0, 50), r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([JSON.stringify(body).slice(0, 50), 400, [field]]);
      }
      expect((await call(h, "POST", "/kb/faqs", { token: s.token })).status).toBe(400);
      for (const body of [
        { question: "abc", answer: "xyz" },
        { question: "q".repeat(300), answer: "a".repeat(2000) },
        { question: `  ${"r".repeat(300)}  `, answer: `${"b".repeat(2000)}\n` },
      ]) {
        const r = await call(h, "POST", "/kb/faqs", { token: s.token, body });
        expect([r.status, r.body.question?.length, r.body.answer?.length]).toEqual([201, body.question.trim().length, body.answer.trim().length]);
      }
      for (const body of [{ question: "" }, { answer: "a".repeat(2001) }, { question: "q".repeat(301) }, { isActive: null }]) {
        expect([JSON.stringify(body).slice(0, 40), (await call(h, "PATCH", `/kb/faqs/${s.faqId}`, { token: s.token, body })).status]).toEqual([JSON.stringify(body).slice(0, 40), 400]);
      }
      expect((await call(h, "PATCH", "/kb/faqs/not-a-uuid", { token: s.token, body: { answer: "Closed" } })).status).toBe(400);
      expect(await q("SELECT question, answer FROM faq_entries WHERE id = $1", [s.faqId])).toEqual([{ question: "Open Sunday?", answer: "Yes, 10 to 6" }]);
    });

    it("the 200-FAQ limit: the 201st is refused (409), removed FAQs don't count", async () => {
      const s = await salon(); // one FAQ already
      await q("INSERT INTO faq_entries (tenant_id, question, answer) SELECT $1, 'Q' || g, 'Answer ' || g FROM generate_series(1, 198) g", [s.tenantId]);
      await q("INSERT INTO faq_entries (tenant_id, question, answer, deleted_at) VALUES ($1, 'Gone?', 'Yes gone', now())", [s.tenantId]);
      const body = { question: "Open late?", answer: "Until 9" };
      expect((await call(h, "POST", "/kb/faqs", { token: s.token, body })).status).toBe(201);
      const over = await call(h, "POST", "/kb/faqs", { token: s.token, body });
      expect([over.status, over.body.error?.code]).toEqual([409, "FAQ_LIMIT"]);
      expect((await call(h, "DELETE", `/kb/faqs/${s.faqId}`, { token: s.token })).status).toBe(204);
      expect((await call(h, "POST", "/kb/faqs", { token: s.token, body })).status).toBe(201);
    });
  });

  describe("Call with AI", () => {
    it("refuses a client whose phone isn't E.164, a removed client, odd reasons, and a non-uuid client", async () => {
      const s = await salon();
      const local = (await q("INSERT INTO clients (tenant_id, first_name, phone_e164) VALUES ($1, 'Local', '9800000001') RETURNING id", [s.tenantId]))[0].id as string;
      const r = await call(h, "POST", `/clients/${local}/outbound-calls`, { token: s.token, body: { reason: "MANUAL" } });
      expect([r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([400, ["clientId"]]);
      for (const reason of ["feedback", "", null, 1, "MISSED_CALL", "LEAD", "STAFF_ABSENCE"]) {
        expect([reason, (await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason } })).status]).toEqual([reason, 400]);
      }
      expect((await call(h, "POST", "/clients/not-a-uuid/outbound-calls", { token: s.token, body: { reason: "MANUAL" } })).status).toBe(400);
      await q("UPDATE clients SET deleted_at = now() WHERE id = $1", [s.clientId]);
      expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "MANUAL" } })).status).toBe(404);
      expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 0 }]);
    });

    it("two quick posts for the same client and reason queue one call; the second answers alreadyQueued", async () => {
      const s = await salon();
      const [a, b] = await Promise.all([1, 2].map(() => call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } })));
      expect([a!.status, b!.status].sort()).toEqual([200, 201]);
      expect(a!.body.id).toBe(b!.body.id);
      expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1 AND client_id = $2", [s.tenantId, s.clientId])).toEqual([{ n: 1 }]);
      const again = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
      expect([again.status, again.body.alreadyQueued, again.body.id]).toEqual([200, true, a!.body.id]);
      // Another reason is another call.
      expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REMINDER" } })).status).toBe(201);
      expect(await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'outbound_call.queue'", [s.tenantId])).toEqual([{ n: 2 }]);
    });

    it("a null scheduledAt means now, not 1970", async () => {
      const s = await salon();
      const before = Date.now();
      const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK", scheduledAt: null } });
      if (r.status === 201) expect(Date.parse(r.body.scheduledAt)).toBeGreaterThanOrEqual(before - 1000);
      else expect(r.status).toBe(400);
    });

    it("a scheduledAt in the past is refused or moved to now", async () => {
      const s = await salon();
      const before = Date.now();
      const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK", scheduledAt: "2020-01-01T00:00:00Z" } });
      if (r.status === 201) expect(Date.parse(r.body.scheduledAt)).toBeGreaterThanOrEqual(before - 1000);
      else expect(r.status).toBe(400);
    });
  });

  describe("paging", () => {
    it("pages calls that share a created_at without repeating or losing any; past the end is empty; limits 1 and 100", async () => {
      const s = await salon();
      const at = "2026-11-05T10:00:00.000Z";
      const all: string[] = [];
      for (let i = 0; i < 5; i++) all.push(await addCall(s, { createdAt: at }));
      const seen: string[] = [];
      for (const page of [1, 2, 3]) {
        const r = await call(h, "GET", `/calls?limit=2&page=${page}`, { token: s.token });
        expect(r.body).toMatchObject({ total: 5, page, limit: 2 });
        seen.push(...r.body.data.map((c: { id: string }) => c.id));
      }
      expect(seen).toHaveLength(5);
      expect([...seen].sort()).toEqual([...all].sort());
      expect(await call(h, "GET", "/calls?limit=2&page=4", { token: s.token }).then((r) => r.body)).toMatchObject({ total: 5, data: [] });
      expect((await call(h, "GET", "/calls?limit=1&page=5", { token: s.token })).body.data).toHaveLength(1);
      expect((await call(h, "GET", "/calls?limit=100", { token: s.token })).body.data).toHaveLength(5);
      for (const bad of ["?limit=0", "?limit=101", "?page=1.5", "?limit=abc", "?page=-1"]) {
        expect([bad, (await call(h, "GET", `/calls${bad}`, { token: s.token })).status]).toEqual([bad, 400]);
        expect([bad, (await call(h, "GET", `/clients/${s.clientId}/calls${bad}`, { token: s.token })).status]).toEqual([bad, 400]);
      }
      const far = await call(h, "GET", `/clients/${s.clientId}/calls?limit=2&page=9`, { token: s.token });
      expect(far.body).toMatchObject({ total: 5, data: [] });
    });

    it("a number search of % or _ matches no number literally containing neither", async () => {
      const s = await salon();
      await addCall(s);
      for (const term of ["%", "_", "%25"]) expect([term, (await ids(s, `?q=${encodeURIComponent(term)}`)).length]).toEqual([term, 0]);
    });
  });

  describe("the salon's days around midnight", () => {
    it("Kolkata: the last millisecond before local midnight is the earlier day, midnight itself the next", async () => {
      const s = await salon("Asia/Kolkata");
      // Local midnight of 2026-11-11 in Kolkata is 2026-11-10T18:30:00.000Z.
      const last = await addCall(s, { createdAt: "2026-11-10T18:29:59.999Z" });
      const first = await addCall(s, { createdAt: "2026-11-10T18:30:00.000Z" });
      expect(await ids(s, "?from=2026-11-10&to=2026-11-10")).toEqual([last]);
      expect(await ids(s, "?from=2026-11-11&to=2026-11-11")).toEqual([first]);
      expect(await ids(s, "?to=2026-11-10")).toEqual([last]);
      expect(await ids(s, "?from=2026-11-11")).toEqual([first]);
    });

    it("Toronto: the 25-hour day the clocks go back (2026-11-01) is one whole day", async () => {
      const s = await salon("America/Toronto");
      const start = await addCall(s, { createdAt: "2026-11-01T04:00:00.000Z" }); // 00:00 EDT
      const lateEst = await addCall(s, { createdAt: "2026-11-02T04:30:00.000Z" }); // 23:30 EST, still Nov 1
      const nextDay = await addCall(s, { createdAt: "2026-11-02T05:00:00.000Z" }); // 00:00 EST Nov 2
      const prevDay = await addCall(s, { createdAt: "2026-11-01T03:59:59.000Z" }); // 23:59:59 EDT Oct 31
      expect(await ids(s, "?from=2026-11-01&to=2026-11-01")).toEqual([lateEst, start]);
      expect(await ids(s, "?from=2026-11-02&to=2026-11-02")).toEqual([nextDay]);
      expect(await ids(s, "?to=2026-10-31")).toEqual([prevDay]);
    });

    it("Santiago: a day whose midnight doesn't exist (clocks jump 00:00→01:00 on 2026-09-06) starts at its first instant", async () => {
      const s = await salon("America/Santiago");
      // 2026-09-06T02:00Z is 22:00 on Sep 5 local (UTC-4); Sep 6 begins at 04:00Z (01:00 local, UTC-3).
      const lateSep5 = await addCall(s, { createdAt: "2026-09-06T02:00:00.000Z" });
      const earlySep6 = await addCall(s, { createdAt: "2026-09-06T04:30:00.000Z" });
      expect(await ids(s, "?from=2026-09-06&to=2026-09-06")).toEqual([earlySep6]);
      expect(await ids(s, "?from=2026-09-05&to=2026-09-05")).toEqual([lateSep5]);
    });
  });
});
