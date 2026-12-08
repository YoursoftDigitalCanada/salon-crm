// The Calls page and a client's Calls tab, API side (Phase 13; modules/calls): the salon's calls newest first, paged
// and filtered by the salon's days, direction, status, client and number; one call with its transcript in order, its
// summary, the tools the AI used and a playable recording (a stored file through a signed link, a provider's URL as
// it is); a client's calls with the AI calls queued for them. The front desk may listen (calls.listen); staff may not.
// Another salon's ids are not found.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dayStart } from "../src/modules/calls/calls.service";
import { AuditService } from "../src/common/audit.service";
import { STORAGE, type StorageProvider } from "../src/modules/storage/storage.provider";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

const dir = mkdtempSync(join(tmpdir(), "salon-calls-"));
let h: Harness;
beforeAll(async () => {
  h = await openHarness({ STORAGE_LOCAL_DIR: dir });
});
afterAll(async () => {
  await h.close();
  rmSync(dir, { recursive: true, force: true });
});

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;

/** A salon (Asia/Kolkata, as register() makes it) with a receptionist and a client. */
async function salon() {
  const o = await register(h);
  const tenantId = (await q("SELECT m.tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1", [o.email]))[0].tenant_id as string;
  const agentId = (await q("INSERT INTO agents (tenant_id, name, status) VALUES ($1, 'Maya', 'live') RETURNING id", [tenantId]))[0].id as string;
  const clientId = (await q("INSERT INTO clients (tenant_id, first_name, last_name, phone_e164) VALUES ($1, 'Priya', 'Shah', '+919800000001') RETURNING id", [tenantId]))[0].id as string;
  return { ...o, tenantId, agentId, clientId };
}
type Salon = Awaited<ReturnType<typeof salon>>;

async function addCall(s: Salon, over: { direction?: string; status?: string; clientId?: string | null; from?: string; createdAt?: string; durationS?: number } = {}) {
  const [row] = await q(
    `INSERT INTO calls (tenant_id, agent_id, direction, from_e164, to_e164, provider, status, client_id, created_at, started_at, duration_s)
     VALUES ($1, $2, $3, $4, '+14165550100', 'twilio', $5, $6, $7, $7, $8) RETURNING id`,
    [s.tenantId, s.agentId, over.direction ?? "inbound", over.from ?? "+919800000001", over.status ?? "completed", over.clientId === undefined ? s.clientId : over.clientId, over.createdAt ?? new Date().toISOString(), over.durationS ?? 62],
  );
  return row.id as string;
}

describe("GET /calls", () => {
  it("lists the salon's calls newest first, with the client, receptionist, outcome and whether there's a recording", async () => {
    const s = await salon();
    const older = await addCall(s, { createdAt: "2026-11-01T10:00:00Z" });
    const newer = await addCall(s, { createdAt: "2026-11-02T10:00:00Z", clientId: null, from: "+14165559999", direction: "outbound", status: "no_answer" });
    await q("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome) VALUES ($1, $2, 'Booked a haircut.', 'positive', 'booked')", [s.tenantId, older]);
    await q("INSERT INTO call_recordings (tenant_id, call_id, url, status) VALUES ($1, $2, 'https://api.twilio.test/rec.mp3', 'completed')", [s.tenantId, older]);

    const r = await call(h, "GET", "/calls", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 2, page: 1, limit: 25 });
    expect(r.body.data.map((c: { id: string }) => c.id)).toEqual([newer, older]);
    expect(r.body.data[1]).toMatchObject({
      id: older,
      direction: "inbound",
      status: "completed",
      fromE164: "+919800000001",
      durationS: 62,
      client: { id: s.clientId, name: "Priya Shah" },
      agent: { id: s.agentId, name: "Maya" },
      outcome: "booked",
      sentiment: "positive",
      hasRecording: true,
    });
    expect(r.body.data[0]).toMatchObject({ client: null, outcome: null, hasRecording: false, direction: "outbound", status: "no_answer" });
  });

  it("filters by the salon's days, direction, status, client and number, and pages", async () => {
    const s = await salon();
    // 2026-11-10 in Kolkata (UTC+5:30) runs from 2026-11-09T18:30Z to 2026-11-10T18:30Z.
    const before = await addCall(s, { createdAt: "2026-11-09T18:00:00Z" });
    const inDay = await addCall(s, { createdAt: "2026-11-09T19:00:00Z", direction: "outbound" });
    const lateInDay = await addCall(s, { createdAt: "2026-11-10T18:00:00Z", status: "failed", clientId: null, from: "+14165551234" });
    const after = await addCall(s, { createdAt: "2026-11-10T19:00:00Z" });
    const ids = async (query: string) => (await call(h, "GET", `/calls${query}`, { token: s.token })).body.data.map((c: { id: string }) => c.id);

    expect(await ids("?from=2026-11-10&to=2026-11-10")).toEqual([lateInDay, inDay]);
    expect(await ids("?from=2026-11-11")).toEqual([after]);
    expect(await ids("?to=2026-11-09")).toEqual([before]);
    expect(await ids("?direction=outbound")).toEqual([inDay]);
    expect(await ids("?status=failed")).toEqual([lateInDay]);
    expect(await ids(`?clientId=${s.clientId}`)).toEqual([after, inDay, before]);
    expect(await ids("?q=5551234")).toEqual([lateInDay]);

    const p1 = await call(h, "GET", "/calls?limit=3", { token: s.token });
    const p2 = await call(h, "GET", "/calls?limit=3&page=2", { token: s.token });
    expect(p1.body).toMatchObject({ total: 4, page: 1, limit: 3 });
    expect(p1.body.data.length).toBe(3);
    expect(p2.body.data.map((c: { id: string }) => c.id)).toEqual([before]);
  });

  it("searches numbers literally: %, _ and \\ match only themselves", async () => {
    const s = await salon();
    const id = await addCall(s, { from: "+919800000077" });
    const ids = async (term: string) => (await call(h, "GET", `/calls?q=${encodeURIComponent(term)}`, { token: s.token })).body.data.map((c: { id: string }) => c.id);
    for (const term of ["%", "_", "\\", "98%77", "9_00"]) expect([term, await ids(term)]).toEqual([term, []]);
    expect(await ids("00077")).toEqual([id]);
  });

  it("refuses filters it doesn't understand", async () => {
    const s = await salon();
    for (const bad of ["?status=lost", "?direction=sideways", "?from=2026-02-30", "?from=2026-11-10&to=2026-11-01", "?clientId=nope", "?limit=500", "?page=0"]) {
      const r = await call(h, "GET", `/calls${bad}`, { token: s.token });
      expect([bad, r.status, r.body.error.code]).toEqual([bad, 400, "VALIDATION_ERROR"]);
    }
  });

  it("never lists deleted calls or another salon's", async () => {
    const s = await salon();
    const other = await salon();
    const gone = await addCall(s);
    await q("UPDATE calls SET deleted_at = now() WHERE id = $1", [gone]);
    await addCall(other);
    const r = await call(h, "GET", "/calls", { token: s.token });
    expect(r.body).toMatchObject({ total: 0, data: [] });
    // Another salon's client as a filter finds nothing.
    expect((await call(h, "GET", `/calls?clientId=${other.clientId}`, { token: s.token })).body).toMatchObject({ total: 0, data: [] });
  });
});

describe("GET /calls/:id", () => {
  it("is the call with its transcript in order, its summary, the tools used, and a recording link that plays", async () => {
    const s = await salon();
    const id = await addCall(s);
    await q(
      `INSERT INTO call_transcript_segments (tenant_id, call_id, speaker, text, start_ms, end_ms) VALUES
        ($1, $2, 'caller', 'I would like a haircut tomorrow.', 2500, 4800),
        ($1, $2, 'agent', 'Thanks for calling Glow!', 0, 2000),
        ($1, $2, 'agent', 'Sure, 11:00 with Rahul?', 5200, 7000)`,
      [s.tenantId, id],
    );
    await q("INSERT INTO call_summaries (tenant_id, call_id, summary, sentiment, outcome, action_items) VALUES ($1, $2, 'Booked a haircut.', 'positive', 'booked', '[\"Send directions\"]')", [s.tenantId, id]);
    await q("INSERT INTO tool_executions (tenant_id, call_id, tool, input, status, latency_ms) VALUES ($1, $2, 'book_appointment', '{}', 'completed', 120)", [s.tenantId, id]);
    const key = `private/tenants/${s.tenantId}/calls/${id}.mp3`;
    const audio = Buffer.from("ID3 fake mp3 bytes");
    await h.app.get<StorageProvider>(STORAGE).upload({ key, body: audio, contentType: "audio/mpeg", contentLength: audio.length });
    await q("INSERT INTO call_recordings (tenant_id, call_id, url, duration_s, status) VALUES ($1, $2, $3, 62, 'completed')", [s.tenantId, id, key]);

    const r = await call(h, "GET", `/calls/${id}`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ id, client: { id: s.clientId, name: "Priya Shah" }, agent: { name: "Maya" }, outcome: "booked", hasRecording: true });
    expect(r.body.transcript.map((x: { speaker: string; startMs: number }) => [x.speaker, x.startMs])).toEqual([
      ["agent", 0],
      ["caller", 2500],
      ["agent", 5200],
    ]);
    expect(r.body.summary).toMatchObject({ summary: "Booked a haircut.", sentiment: "positive", outcome: "booked", actionItems: ["Send directions"] });
    expect(r.body.tools).toEqual([expect.objectContaining({ tool: "book_appointment", status: "completed", latencyMs: 120 })]);
    expect(r.body.recording).toMatchObject({ durationS: 62, status: "completed", url: expect.stringMatching(/^http:\/\/api\.test\/api\/v1\/call-recordings\/[0-9a-f-]{36}\?t=.+&e=\d+&s=.+$/) });

    // The signed link plays without a token; a tampered or foreign one is a plain 404.
    const path = r.body.recording.url.replace("http://api.test/api/v1", "");
    const play = await h.app.inject({ method: "GET", url: `/api/v1${path}` });
    expect(play.statusCode).toBe(200);
    expect(play.headers["content-type"]).toBe("audio/mpeg");
    expect(play.rawPayload.equals(audio)).toBe(true);
    expect((await h.app.inject({ method: "GET", url: `/api/v1${path.replace(/s=[^&]+/, "s=forged")}` })).statusCode).toBe(404);
    const other = await salon();
    expect((await h.app.inject({ method: "GET", url: `/api/v1${path.replace(/t=[^&]+/, `t=${other.tenantId}`)}` })).statusCode).toBe(404);
  });

  it("passes a provider's recording URL on as it is, and has no recording when there is none", async () => {
    const s = await salon();
    const withUrl = await addCall(s);
    await q("INSERT INTO call_recordings (tenant_id, call_id, url, status) VALUES ($1, $2, 'https://api.twilio.test/Recordings/RE1.mp3', 'completed')", [s.tenantId, withUrl]);
    expect((await call(h, "GET", `/calls/${withUrl}`, { token: s.token })).body.recording.url).toBe("https://api.twilio.test/Recordings/RE1.mp3");
    const bare = await addCall(s);
    const r = await call(h, "GET", `/calls/${bare}`, { token: s.token });
    expect(r.body).toMatchObject({ transcript: [], summary: null, recording: null, tools: [] });
  });

  it("is not found when deleted, unknown, or another salon's", async () => {
    const s = await salon();
    const id = await addCall(s);
    await q("UPDATE calls SET deleted_at = now() WHERE id = $1", [id]);
    expect((await call(h, "GET", `/calls/${id}`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/calls/00000000-0000-4000-8000-000000000000", { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/calls/not-a-uuid", { token: s.token })).status).toBe(400);
  });
});

describe("GET /clients/:id/calls", () => {
  it("is the client's calls and the AI calls queued for them", async () => {
    const s = await salon();
    const mine = await addCall(s);
    await addCall(s, { clientId: null });
    await q("INSERT INTO outbound_calls (tenant_id, client_id, reason, scheduled_at, status) VALUES ($1, $2, 'FEEDBACK', now(), 'pending'), ($1, $2, 'REMINDER', now(), 'completed')", [s.tenantId, s.clientId]);
    const r = await call(h, "GET", `/clients/${s.clientId}/calls`, { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ total: 1, page: 1 });
    expect(r.body.data.map((c: { id: string }) => c.id)).toEqual([mine]);
    expect(r.body.queued).toEqual([expect.objectContaining({ reason: "FEEDBACK", status: "pending" })]);
  });

  it("is not found for a deleted or unknown client", async () => {
    const s = await salon();
    await q("UPDATE clients SET deleted_at = now() WHERE id = $1", [s.clientId]);
    expect((await call(h, "GET", `/clients/${s.clientId}/calls`, { token: s.token })).status).toBe(404);
    expect((await call(h, "GET", "/clients/00000000-0000-4000-8000-000000000000/calls", { token: s.token })).status).toBe(404);
  });
});

describe("who may read calls", () => {
  it("owners, managers and the front desk (calls.listen); not staff, not signed-out visitors", async () => {
    const s = await salon();
    const id = await addCall(s);
    for (const role of ["manager", "receptionist"]) {
      const m = await joinAs(h, s.token, role);
      expect([role, (await call(h, "GET", "/calls", { token: m.token })).status]).toEqual([role, 200]);
      expect([role, (await call(h, "GET", `/calls/${id}`, { token: m.token })).status]).toEqual([role, 200]);
      expect([role, (await call(h, "GET", `/clients/${s.clientId}/calls`, { token: m.token })).status]).toEqual([role, 200]);
    }
    const staff = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/calls", { token: staff.token })).status).toBe(403);
    expect((await call(h, "GET", `/calls/${id}`, { token: staff.token })).status).toBe(403);
    expect((await call(h, "GET", `/clients/${s.clientId}/calls`, { token: staff.token })).status).toBe(403);
    expect((await call(h, "GET", "/calls")).status).toBe(401);
  });

  it("another salon gets 404 for every call, client and recording id", async () => {
    const s = await salon();
    const outsider = await salon();
    const id = await addCall(s);
    const key = `private/tenants/${s.tenantId}/calls/${id}.mp3`;
    const audio = Buffer.from("ID3 salon audio");
    await h.app.get<StorageProvider>(STORAGE).upload({ key, body: audio, contentType: "audio/mpeg", contentLength: audio.length });
    const [rec] = await q("INSERT INTO call_recordings (tenant_id, call_id, url, status) VALUES ($1, $2, $3, 'completed') RETURNING id", [s.tenantId, id, key]);
    await expectIsolated(h, outsider.token, [
      { method: "GET", url: `/calls/${id}` },
      { method: "GET", url: `/clients/${s.clientId}/calls` },
      { method: "GET", url: `/call-recordings/${rec.id}` },
    ]);
    // The outsider's own signed link, pointed at this salon's recording (its id, or its salon too), plays nothing.
    const theirs = await addCall(outsider);
    const theirKey = `private/tenants/${outsider.tenantId}/calls/${theirs}.mp3`;
    await h.app.get<StorageProvider>(STORAGE).upload({ key: theirKey, body: audio, contentType: "audio/mpeg", contentLength: audio.length });
    await q("INSERT INTO call_recordings (tenant_id, call_id, url, status) VALUES ($1, $2, $3, 'completed')", [outsider.tenantId, theirs, theirKey]);
    const link = (await call(h, "GET", `/calls/${theirs}`, { token: outsider.token })).body.recording.url.replace("http://api.test/api/v1", "") as string;
    expect((await h.app.inject({ method: "GET", url: `/api/v1${link}` })).statusCode).toBe(200);
    const swapped = link.replace(/call-recordings\/[0-9a-f-]{36}/, `call-recordings/${rec.id}`);
    expect((await h.app.inject({ method: "GET", url: `/api/v1${swapped}` })).statusCode).toBe(404);
    expect((await h.app.inject({ method: "GET", url: `/api/v1${swapped.replace(/t=[^&]+/, `t=${s.tenantId}`)}` })).statusCode).toBe(404);
  });

  it("starts a salon day at its first real minute where clocks skip midnight", () => {
    // America/Santiago: 2024-09-08 00:00 doesn't exist (clocks go from 00:00 -04 to 01:00 -03), so the day starts at 04:00 UTC.
    expect(new Date(dayStart("2024-09-08", "America/Santiago")).toISOString()).toBe("2024-09-08T04:00:00.000Z");
    // An ordinary day starts at its midnight.
    expect(new Date(dayStart("2024-09-09", "America/Santiago")).toISOString()).toBe("2024-09-09T03:00:00.000Z");
    expect(new Date(dayStart("2024-03-31", "Asia/Kolkata")).toISOString()).toBe("2024-03-30T18:30:00.000Z");
  });
});

describe("POST /clients/:id/outbound-calls (Call with AI)", () => {
  it("queues a call for the AI to place, shows it on the client's Calls tab, and audits it", async () => {
    const s = await salon();
    const before = Date.now();
    const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ id: expect.any(String), status: "pending", scheduledAt: expect.any(String), reason: "FEEDBACK", alreadyQueued: false });
    expect(Date.parse(r.body.scheduledAt)).toBeGreaterThanOrEqual(before - 1000);
    const [row] = await q("SELECT client_id, reason, status, source FROM outbound_calls WHERE id = $1", [r.body.id]);
    expect(row).toEqual({ client_id: s.clientId, reason: "FEEDBACK", status: "pending", source: "manual" });
    expect((await call(h, "GET", `/clients/${s.clientId}/calls`, { token: s.token })).body.queued).toEqual([expect.objectContaining({ id: r.body.id, reason: "FEEDBACK" })]);
    expect(await q("SELECT entity_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = 'outbound_call.queue'", [s.tenantId])).toEqual([{ entity_id: r.body.id, diff: { clientId: s.clientId, reason: "FEEDBACK" } }]);
  });

  it("queues one call when the same request comes twice at once", async () => {
    const s = await salon();
    const [a, b] = await Promise.all([1, 2].map(() => call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "NO_SHOW" } })));
    expect([a!.status, b!.status].sort()).toEqual([200, 201]);
    expect(a!.body.id).toBe(b!.body.id);
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 1 }]);
  });

  it("queues one call per client and reason while it waits: asking again returns that call (200) and queues nothing", async () => {
    const s = await salon();
    const first = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REBOOK_DUE" } });
    expect(first.status).toBe(201);
    for (const status of ["pending", "scheduled", "dialing"]) {
      await q("UPDATE outbound_calls SET status = $2 WHERE id = $1", [first.body.id, status]);
      const again = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REBOOK_DUE" } });
      expect([status, again.status, again.body]).toEqual([status, 200, { id: first.body.id, status, scheduledAt: first.body.scheduledAt, reason: "REBOOK_DUE", alreadyQueued: true }]);
    }
    // Another reason is another call; once the first is placed or over, the same reason queues anew.
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } })).status).toBe(201);
    for (const status of ["in_progress", "completed", "failed", "cancelled", "skipped"]) {
      await q("UPDATE outbound_calls SET status = $2 WHERE tenant_id = $1 AND reason = 'REBOOK_DUE'", [s.tenantId, status]);
      const next = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REBOOK_DUE" } });
      expect([status, next.status, next.body.alreadyQueued]).toEqual([status, 201, false]);
    }
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 7 }]);
    expect(await q("SELECT count(*)::int AS n FROM audit_logs WHERE tenant_id = $1 AND action = 'outbound_call.queue'", [s.tenantId])).toEqual([{ n: 7 }]);
  });

  it("takes a missing or null time as now; refuses one in the past (a minute's grace) or not a date", async () => {
    const s = await salon();
    const before = Date.now();
    const n = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK", scheduledAt: null } });
    expect(n.status).toBe(201);
    expect(Date.parse(n.body.scheduledAt)).toBeGreaterThanOrEqual(before - 1000);
    expect(Date.parse(n.body.scheduledAt)).toBeLessThan(Date.now() + 1000);
    for (const scheduledAt of ["2020-01-01T00:00:00Z", new Date(Date.now() - 5 * 60_000).toISOString(), "tomorrow", 0, ""]) {
      const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REMINDER", scheduledAt } });
      expect([String(scheduledAt), r.status, Object.keys(r.body.error?.fields ?? {})]).toEqual([String(scheduledAt), 400, ["scheduledAt"]]);
    }
    const soon = new Date(Date.now() + 3_600_000).toISOString();
    const later = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REMINDER", scheduledAt: soon } });
    expect([later.status, later.body.scheduledAt]).toEqual([201, soon]);
  });

  it("queues and audits together: if the audit can't be written, no call is queued", async () => {
    const s = await salon();
    const spy = jest.spyOn(AuditService.prototype, "write").mockRejectedValueOnce(new Error("audit store down"));
    try {
      const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "BIRTHDAY" } });
      expect(r.status).toBe(500);
    } finally {
      spy.mockRestore();
    }
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 0 }]);
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "BIRTHDAY" } })).status).toBe(201);
  });

  it("refuses reasons only the system raises, a time too far ahead, and a client without a phone", async () => {
    const s = await salon();
    for (const body of [{}, { reason: "CAMPAIGN" }, { reason: "WAITLIST_OFFER" }, { reason: "nope" }, { reason: "FEEDBACK", scheduledAt: new Date(Date.now() + 40 * 86_400_000).toISOString() }]) {
      const r = await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body });
      expect([JSON.stringify(body), r.status]).toEqual([JSON.stringify(body), 400]);
    }
    const silent = (await q("INSERT INTO clients (tenant_id, first_name) VALUES ($1, 'Nophone') RETURNING id", [s.tenantId]))[0].id as string;
    const r = await call(h, "POST", `/clients/${silent}/outbound-calls`, { token: s.token, body: { reason: "MANUAL" } });
    expect(r.status).toBe(400);
    expect(r.body.error.fields.clientId).toBeDefined();
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 0 }]);
  });

  it("is for whoever may trigger calls (owners, managers, front desk), not staff; another salon gets 404", async () => {
    const s = await salon();
    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: desk.token, body: { reason: "REMINDER" } })).status).toBe(201);
    const staff = await joinAs(h, s.token, "staff");
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: staff.token, body: { reason: "REMINDER" } })).status).toBe(403);
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { body: { reason: "REMINDER" } })).status).toBe(401);
    const outsider = await salon();
    await expectIsolated(h, outsider.token, [{ method: "POST", url: `/clients/${s.clientId}/outbound-calls`, body: { reason: "REMINDER" } }]);
    await q("UPDATE clients SET deleted_at = now() WHERE id = $1", [s.clientId]);
    expect((await call(h, "POST", `/clients/${s.clientId}/outbound-calls`, { token: s.token, body: { reason: "REMINDER" } })).status).toBe(404);
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 1 }]);
  });
});
