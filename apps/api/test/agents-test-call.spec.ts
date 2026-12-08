// The dashboard's browser test call, API side (modules/agents/agents.controller.ts; review log #74, step 6): an owner or
// manager (settings.manage) starts a test call with one of the salon's receptionists; the call is saved ringing as a
// browser call and the answer is a one-time WebSocket URL on the voice service, signed with the secret the two services
// share. Another salon's or a deleted receptionist is not found; without the shared secret the server says test calls
// aren't set up.
import { readBrowserTestTicket } from "@salon/server-kit";
import { readEnv } from "../src/env";
import { call, type Harness, joinAs, openHarness, register } from "./support";

const TOKEN = "voice-internal-token-for-tests-0123456789";

let h: Harness;
let bare: Harness;
beforeAll(async () => {
  h = await openHarness({ VOICE_INTERNAL_TOKEN: TOKEN, VOICE_PUBLIC_URL: "https://voice.salon.test" });
  bare = await openHarness();
});
afterAll(async () => {
  await h.close();
  await bare.close();
});

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
async function salon(hh = h) {
  const o = await register(hh);
  const tenantId = (await hh.owner.query("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email])).rows[0].tenant_id as string;
  // Receptionists are made on the AI Agent page (not built yet): straight into the table.
  const agentId = (await hh.owner.query("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId])).rows[0].id as string;
  return { ...o, tenantId, agentId };
}

describe("browser test calls", () => {
  it("lists the salon's receptionists and starts a test call: saved ringing, a signed one-minute URL on the voice service", async () => {
    const s = await salon();
    const list = await call(h, "GET", "/agents", { token: s.token });
    expect(list.status).toBe(200);
    expect(list.body).toEqual({ data: [{ id: s.agentId, name: "Maya", language: "en", status: "live" }] });

    const before = Date.now();
    const r = await call(h, "POST", `/agents/${s.agentId}/test-call`, { token: s.token });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ callId: expect.any(String), url: expect.stringMatching(/^wss:\/\/voice\.salon\.test\/ws\/browser-test\/[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/), expiresAt: expect.any(String) });
    const expires = Date.parse(r.body.expiresAt);
    expect(expires - before).toBeGreaterThanOrEqual(59_000);
    expect(expires - before).toBeLessThanOrEqual(61_000);
    const ticket = decodeURIComponent(r.body.url.split("/").pop());
    expect(readBrowserTestTicket(TOKEN, ticket)).toEqual({ tenantId: s.tenantId, callId: r.body.callId, expiresAt: expires });
    expect(readBrowserTestTicket("another-secret-0123456789abcdef01234", ticket)).toBeNull();

    const [row] = await q("SELECT tenant_id, agent_id, provider, direction, status, from_e164, to_e164, started_at FROM calls WHERE id = $1", [r.body.callId]);
    expect(row).toMatchObject({ tenant_id: s.tenantId, agent_id: s.agentId, provider: "browser", direction: "inbound", status: "ringing", from_e164: "browser", to_e164: "browser" });
    expect(row.started_at).toBeInstanceOf(Date);
    expect(await q("SELECT user_id, entity_id FROM audit_logs WHERE tenant_id = $1 AND action = 'agent.test_call'", [s.tenantId])).toEqual([{ user_id: expect.any(String), entity_id: r.body.callId }]);
  });

  it("marks an earlier test call nobody joined as cancelled, once its ticket and start window are over (75 s)", async () => {
    const s = await salon();
    const ringing = async (secondsAgo: number) =>
      (await q(`INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, status, created_at) VALUES ($1, $2, 'inbound', 'browser', 'browser', 'browser', 'ringing', now() - interval '${secondsAgo} seconds') RETURNING id`, [s.tenantId, s.agentId]))[0].id as string;
    const old = await ringing(80);
    // Its ticket expired at 60 s, but a socket opened at 59 s may still send start for 10 s more: left alone.
    const recent = await ringing(65);
    const r = await call(h, "POST", `/agents/${s.agentId}/test-call`, { token: s.token });
    expect(r.status).toBe(201);
    expect(await q("SELECT status, end_reason FROM calls WHERE id = $1", [old])).toEqual([{ status: "cancelled", end_reason: "not_joined" }]);
    expect(await q("SELECT status FROM calls WHERE id = $1", [recent])).toEqual([{ status: "ringing" }]);
    expect(await q("SELECT status FROM calls WHERE id = $1", [r.body.callId])).toEqual([{ status: "ringing" }]);
  });

  it("needs the voice service's public URL set in production when test calls are on", () => {
    const prod = { NODE_ENV: "production", CAPTCHA_PROVIDER: "none", DATABASE_URL: "postgresql://x/y", REDIS_URL: "redis://x", JWT_ACCESS_SECRET: "x".repeat(32), REFRESH_TOKEN_PEPPER: "y".repeat(32), ENCRYPTION_KEY: Buffer.alloc(32).toString("base64") };
    expect(() => readEnv({ ...prod, VOICE_INTERNAL_TOKEN: TOKEN })).toThrow(/VOICE_PUBLIC_URL is required/);
    expect(readEnv({ ...prod, VOICE_INTERNAL_TOKEN: TOKEN, VOICE_PUBLIC_URL: "http://localhost:8100" }).VOICE_PUBLIC_URL).toBe("http://localhost:8100");
    // Without the shared secret no test call can be made, so nothing is needed.
    expect(readEnv(prod).VOICE_PUBLIC_URL).toBe("http://localhost:4100");
    expect(readEnv({ ...prod, VOICE_INTERNAL_TOKEN: "" }).VOICE_PUBLIC_URL).toBe("http://localhost:4100");
    expect(readEnv({ ...prod, NODE_ENV: "test", VOICE_INTERNAL_TOKEN: TOKEN }).VOICE_PUBLIC_URL).toBe("http://localhost:4100");
  });

  it("needs settings.manage", async () => {
    const s = await salon();
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "POST", `/agents/${s.agentId}/test-call`, { token: desk.token })).status).toBe(403);
    expect((await call(h, "GET", "/agents", { token: desk.token })).status).toBe(403);
    expect((await call(h, "POST", `/agents/${s.agentId}/test-call`)).status).toBe(401);
    const manager = await joinAs(h, s.token, "manager");
    expect((await call(h, "POST", `/agents/${s.agentId}/test-call`, { token: manager.token })).status).toBe(201);
  });

  it("can't start another salon's receptionist, a deleted one, or one that doesn't exist; nothing is saved", async () => {
    const s = await salon();
    const other = await salon();
    const count = async () => Number((await q("SELECT count(*) FROM calls WHERE agent_id IN ($1, $2)", [s.agentId, other.agentId]))[0].count);
    expect((await call(h, "POST", `/agents/${other.agentId}/test-call`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/agents", { token: s.token })).body.data.map((a: { id: string }) => a.id)).toEqual([s.agentId]);
    await q("UPDATE agents SET deleted_at = now() WHERE id = $1", [s.agentId]);
    expect((await call(h, "POST", `/agents/${s.agentId}/test-call`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/agents", { token: s.token })).body).toEqual({ data: [] });
    expect((await call(h, "POST", "/agents/00000000-0000-4000-8000-000000000000/test-call", { token: s.token })).status).toBe(404);
    expect((await call(h, "POST", "/agents/not-an-id/test-call", { token: s.token })).status).toBe(400);
    expect(await count()).toBe(0);
  });

  it("says test calls aren't set up when the voice service's secret isn't configured", async () => {
    const s = await salon(bare);
    const r = await call(bare, "POST", `/agents/${s.agentId}/test-call`, { token: s.token });
    expect(r.status).toBe(503);
    expect(r.body.error).toMatchObject({ code: "VOICE_NOT_SET_UP", message: expect.stringContaining("Test calls aren't available") });
    expect((await bare.owner.query("SELECT count(*) FROM calls WHERE agent_id = $1", [s.agentId])).rows[0].count).toBe("0");
  });
});
