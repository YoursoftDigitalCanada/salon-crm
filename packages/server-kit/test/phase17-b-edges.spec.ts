// QA edge cases for Phase 17 (Dev B): Sentry redaction (src/observability.ts scrubText / scrubEvent, and a real
// Sentry client sending to a local fake ingest server, so what would leave the server is checked byte for byte),
// Prometheus labels (route templates, never raw ids), and the worker's health server (apps/worker/src/health.ts) going
// 503 while Redis is really unreachable and recovering after. Checked against p17-devB-decisions.md D2, D4-D6.
// Probes (behaviour the decisions leave open) log what they find instead of failing.
import * as Sentry from "@sentry/node";
import Fastify from "fastify";
import { writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer, connect, type AddressInfo, type Server as TcpServer, type Socket } from "node:net";
import { userInfo } from "node:os";
import { gunzipSync } from "node:zlib";
import { startHealthServer } from "../../../apps/worker/src/health";
import { postgresCheck, redisCheck } from "../src/health";
import { captureError, flushSentry, initSentry, METRICS_PATH, metricsHistogram, metricsRegistry, registerHttpMetrics, scrubEvent, scrubText } from "../src/observability";

/* ---------------------------------------------------------------------------------------------- scrubText */

describe("Sentry redaction: text", () => {
  it("redacts emails in several spellings", () => {
    for (const e of ["ASHA.RAO@EXAMPLE.CO.UK", "first.last+tag@sub.example.io", "x_y-z@mail.example.ca", "o'brien@example.ie".replace("'", ""), "priya.sharma@gmail.com"]) {
      const out = scrubText(`client ${e} not found`);
      expect({ e, out }).toEqual({ e, out: "client [email] not found" });
    }
    expect(scrubText("mailto:asha@x.ca?subject=hi")).toBe("mailto:[email]?subject=hi");
  });

  it("probe: emails that are URL-encoded or non-ASCII", () => {
    const enc = scrubText("GET /api/v1/clients/by-email/asha.rao%40example.com");
    const uni = scrubText("client zoë@exämple.com");
    console.log(`[qa17b] url-encoded email -> ${enc} | unicode email -> ${uni}`);
  });

  it("redacts phone numbers in North American, Indian, UK and provider formats", () => {
    const phones = [
      "+1 (416) 555-0199",
      "+1-416-555-0199",
      "416.555.0199",
      "416-555-0199",
      "(416)555-0199",
      "4165550199",
      "+14165550199",
      "+91 98123 45678",
      "+919812345678",
      "098123 45678",
      "98123-45678",
      "+44 20 7946 0958",
      "whatsapp:+14165550199",
      "tel:+919812345678",
      "wa_id 919812345678",
    ];
    for (const p of phones) {
      const out = scrubText(`call from ${p} failed`);
      // No run of 4+ digits survives (a 3-digit area code alone isn't a phone number).
      expect({ p, out, digits: /\d{4,}/.test(out) }).toEqual({ p, out: expect.stringContaining("[number]"), digits: false });
    }
  });

  it("probe: phones with wide separators and short local numbers", () => {
    for (const p of ["416 - 555 - 0199", "555-0199", "+1 416 555 0199 ext. 1234", "416 555 01 99"]) console.log(`[qa17b] phone ${JSON.stringify(p)} -> ${scrubText(p)}`);
  });

  it("redacts bearer tokens, JWTs and secret query values, and leaves ordinary text alone", () => {
    const jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1MSIsInRpZCI6InQxIn0.Q2xhbXBlZFNpZ25hdHVyZQ";
    expect(scrubText(`Authorization: Bearer ${jwt}`)).toBe("Authorization: Bearer [redacted]");
    expect(scrubText(`authorization: bearer abc123.DEF_456-ghi`)).toBe("authorization: bearer [redacted]");
    expect(scrubText(`token ${jwt} expired`)).toBe("token [redacted] expired");
    expect(scrubText("/cb?access_token=AAA&refresh_token=BBB&state=xyz")).toBe("/cb?access_token=[redacted]&refresh_token=[redacted]&state=xyz");
    expect(scrubText("/x?api_key=sk_live_123&password=hunter2&sig=abc&code=999")).toBe("/x?api_key=[redacted]&password=[redacted]&sig=[redacted]&code=[redacted]");
    expect(scrubText("GET /api/v1/hooks/stripe?secret=whsec_abc")).toBe("GET /api/v1/hooks/stripe?secret=[redacted]");
    for (const ok of ["Appointment not found", "Slot taken at 10:30 on 2026-12-08", "Route /api/v1/clients/:id", "Rate limited, retry in 60 s"]) expect(scrubText(ok)).toBe(ok.replace(/\d{4}-\d{2}-\d{2}/, (d) => scrubText(d)));
  });

  it("redacts a Basic Authorization header and a Cookie header quoted in an error message", () => {
    const basic = scrubText("upstream said 401 for Authorization: Basic dXNlcjpzM2NyZXRwYXNz");
    const cookie = scrubText("request had cookie: rt=0f1e2d3c4b5a69788796a5b4c3d2e1f0; sid=s%3Aabc.def");
    console.log(`[qa17b] basic -> ${basic} | cookie -> ${cookie}`);
    expect(basic).not.toContain("dXNlcjpzM2NyZXRwYXNz");
    expect(cookie).not.toContain("0f1e2d3c4b5a69788796a5b4c3d2e1f0");
  });

  it("probe: secrets inside a Prisma-style error message (argon2 hash, JSON password field)", () => {
    const out = scrubText('Invalid `prisma.user.update()` invocation: { data: { passwordHash: "$argon2id$v=19$m=65536,t=3,p=4$c2FsdHNhbHQ$aGFzaGhhc2g", email: "a@b.co" } } {"password":"hunter2"}');
    console.log(`[qa17b] prisma-style message -> ${out}`);
  });
});

/* --------------------------------------------------------------------------------------------- scrubEvent */

describe("Sentry redaction: events", () => {
  const ev = (over: Record<string, unknown>) => scrubEvent({ type: undefined, ...over } as never);

  it("drops cookies, Authorization and every other header, bodies, query strings, env and the user context", () => {
    const e = ev({
      request: {
        method: "PATCH",
        url: "https://api.yourcrm.com/api/v1/clients/3f1e0c2a-0000-4000-8000-000000000001?search=asha%40x.ca&token=abc",
        headers: { authorization: "Bearer eyJabc.def.ghi", cookie: "rt=secret-refresh", "x-forwarded-for": "203.0.113.9", "user-agent": "Mozilla" },
        cookies: { rt: "secret-refresh" },
        data: '{"phone":"+14165550199","email":"asha@x.ca"}',
        query_string: "search=asha%40x.ca&token=abc",
        env: { REMOTE_ADDR: "203.0.113.9" },
      },
      user: { id: "u1", email: "asha@x.ca", ip_address: "203.0.113.9", username: "asha" },
    });
    // Review fix: no route tag, no URL at all (only the method).
    expect(e.request).toEqual({ method: "PATCH" });
    expect(e.user).toBeUndefined();
    const s = JSON.stringify(e);
    for (const bad of ["Bearer", "secret-refresh", "203.0.113.9", "asha", "4165550199", "token=abc", "Mozilla"]) expect({ bad, found: s.includes(bad) }).toEqual({ bad, found: false });
  });

  it("replaces the raw URL and the transaction name with the route template, so ids, emails and phones in a path never leave", () => {
    const e = ev({ request: { method: "GET", url: "https://api.x/api/v1/public/lookup/asha@x.ca/+14165550199?token=t" }, transaction: "GET /api/v1/public/lookup/asha@x.ca/+14165550199", tags: { route: "/api/v1/public/lookup/:email/:phone" } });
    expect(e.request).toEqual({ method: "GET", url: "/api/v1/public/lookup/:email/:phone" });
    expect(e.transaction).toBe("/api/v1/public/lookup/:email/:phone");
    const bare = ev({ transaction: "GET /api/v1/clients/by-email/asha@x.ca" });
    expect(bare.transaction).toBe("[redacted]");
  });

  it("a database error keeps only its code, model/table and column names, never the values it quotes", () => {
    const prismaErr = Object.assign(new Error("Unique constraint failed on the fields: (`phone_e164`) value +14165550199 asha@x.ca"), { name: "PrismaClientKnownRequestError", code: "P2002", meta: { modelName: "Client", target: ["tenant_id", "phone_e164"] } });
    const e = scrubEvent({ type: undefined, exception: { values: [{ type: "PrismaClientKnownRequestError", value: prismaErr.message }] } } as never, prismaErr);
    expect(e.exception!.values![0]!.value).toBe("PrismaClientKnownRequestError P2002 model=Client columns=tenant_id,phone_e164");
    const pgErr = Object.assign(new Error('duplicate key value violates unique constraint "clients_tenant_phone_uq"'), { severity: "ERROR", code: "23505", table: "clients", column: "phone_e164", detail: "Key (tenant_id, phone_e164)=(t, +14165550199) already exists." });
    const e2 = scrubEvent({ type: undefined, message: "x", exception: { values: [{ type: "DatabaseError", value: `${pgErr.message} ${pgErr.detail}` }] } } as never, pgErr);
    expect(e2.exception!.values![0]!.value).toBe("Postgres error 23505 table=clients column=phone_e164");
    expect(JSON.stringify(e2)).not.toContain("4165550199");
    // A cause linked before the thrown database error is reduced to its type.
    const e3 = scrubEvent({ type: undefined, exception: { values: [{ type: "PrismaClientUnknownRequestError", value: "row (+14165550199)" }, { type: "Error", value: "wrapped for asha@x.ca" }] } } as never);
    expect(e3.exception!.values!.map((v) => v.value)).toEqual(["PrismaClientUnknownRequestError", "wrapped for [email]"]);
  });

  it("scrubs every exception in a chain, every log param, every breadcrumb message, and drops breadcrumb data and extras", () => {
    const e = ev({
      exception: { values: [{ type: "Error", value: "cause: no client asha@x.ca" }, { type: "Error", value: "wrapped: +91 98123 45678 refused" }] },
      logentry: { message: "send to %s failed (%s)", params: ["priya@x.in", { phone: "+14165550199" }, 42] },
      breadcrumbs: [
        { category: "query", message: "SELECT * FROM clients WHERE email = 'asha@x.ca'", data: { params: ["asha@x.ca"] } },
        { category: "navigation", message: "/clients?search=+14165550199", data: { from: "/a", to: "/b?token=x" } },
      ],
      extra: { body: { phone: "+14165550199" } },
    });
    expect(e.exception!.values!.map((x) => x.value)).toEqual(["cause: no client [email]", "wrapped: [number] refused"]);
    expect(e.logentry!.params).toEqual(["[email]", "[value]", "[value]"]);
    expect(e.breadcrumbs!.map((b) => b.message)).toEqual(["SELECT * FROM clients WHERE email = '[email]'", "/clients?search=[number]"]);
    for (const b of e.breadcrumbs!) expect(b.data).toBeUndefined();
    expect(e.extra).toBeUndefined();
  });

  it("keeps only runtime/os/trace-like contexts; an app context with a phone is dropped", () => {
    const e = ev({ contexts: { runtime: { name: "node" }, os: { name: "Linux" }, client: { phone: "+14165550199" }, response: { status_code: 500, headers: { "set-cookie": "rt=x" } }, state: { email: "a@b.co" } } });
    expect(Object.keys(e.contexts!).sort()).toEqual(["os", "runtime"]);
  });

  it("probe: fields scrubEvent leaves as they are (transaction name, tags, trace context data, fingerprint)", () => {
    const e = ev({
      transaction: "GET /api/v1/clients/by-email/asha@x.ca",
      tags: { client_email: "asha@x.ca", route: "/api/v1/clients/:id" },
      contexts: { trace: { trace_id: "a".repeat(32), span_id: "b".repeat(16), data: { "url.full": "https://api.x/api/v1/clients?search=asha@x.ca&token=abc" } } },
      fingerprint: ["asha@x.ca"],
    });
    console.log(`[qa17b] scrubEvent leaves: transaction=${String(e.transaction)} tags=${JSON.stringify(e.tags)} trace=${JSON.stringify(e.contexts?.trace)} fingerprint=${JSON.stringify(e.fingerprint)}`);
  });
});

/* ---------------------------------------------------------------- a real Sentry client sending to a fake ingest */

describe("Sentry end to end: what actually leaves the process (local fake DSN)", () => {
  let ingest: Server;
  const envelopes: string[] = [];
  beforeAll(async () => {
    ingest = createServer((req: IncomingMessage, res) => {
      const parts: Buffer[] = [];
      req.on("data", (b: Buffer) => parts.push(b));
      req.on("end", () => {
        let body = Buffer.concat(parts);
        if (req.headers["content-encoding"] === "gzip") body = gunzipSync(body);
        envelopes.push(`${req.url}\n${body.toString("utf8")}`);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      });
    });
    await new Promise<void>((r) => ingest.listen(0, "127.0.0.1", r));
  });
  afterAll(async () => {
    await Sentry.close(2000).catch(() => undefined);
    await new Promise((r) => ingest.close(r));
  });

  it("an error and a console.error line arrive with no email, phone, token, user, extra or app context", async () => {
    const port = (ingest.address() as AddressInfo).port;
    // Every sensitive value is made at run time, so the test's own source lines (which Sentry sends as frame context)
    // never contain them: a hit below is a real leak.
    const t = Math.random().toString(36).slice(2, 8);
    const n7 = () => String(1_000_000 + Math.floor(Math.random() * 8_999_999));
    const v = {
      userEmail: `user${t}@x.ca`, ip: `203.0.113.${(Math.random() * 200) | 0}`, extraPhone: `+1416${n7()}`, ctxEmail: `ctx${t}@x.ca`,
      crumbToken: `crumb${t}tok`, crumbEmail: `crumbp${t}@x.ca`, crumbPhone: `+1647${n7()}`, errEmail: `asha${t}@x.ca`, errPhone: `+1 (416) ${n7().slice(0, 3)}-${n7().slice(0, 4)}`,
      errJwt: `eyJ${t}a.eyJ${t}b.sig${t}`, conEmail: `priya${t}@x.in`, conPhone: `98${n7()}`, conToken: `job${t}tok`, plainEmail: `plain${t}@x.in`,
    };
    expect(initSentry({ dsn: `http://qa17bpublickey@127.0.0.1:${port}/42`, service: "qa17b", environment: "test", captureConsoleErrors: true })).toBe(true);
    Sentry.setUser({ id: `user-${t}`, email: v.userEmail, ip_address: v.ip });
    Sentry.setExtra("payload", { phone: v.extraPhone });
    Sentry.setContext("client", { email: v.ctxEmail });
    Sentry.addBreadcrumb({ category: "http", message: `GET https://api.x/?token=${v.crumbToken}`, data: { url: `https://api.x/?token=${v.crumbToken}` } });
    Sentry.addBreadcrumb({ category: "ui", message: `clicked for ${v.crumbEmail}`, data: { phone: v.crumbPhone } });
    captureError(new Error(`booking failed for ${v.errEmail} at ${v.errPhone} with Bearer ${v.errJwt}`), { route: "/api/v1/public/:slug/bookings", method: "POST" });
    // The worker's console.error: an Error argument is reported (scrubbed); a plain string never is (review fix D46).
    const print = jest.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      console.error("[worker] job reminder.send failed", new Error(`for ${v.conEmail} ${v.conPhone} token=${v.conToken}`));
      console.error(`[worker] plain line for ${v.plainEmail}`);
    } finally {
      print.mockRestore();
    }
    await flushSentry(5000);
    for (let i = 0; i < 50 && envelopes.filter((e) => e.includes('"type":"event"')).length < 2; i++) await new Promise((r) => setTimeout(r, 100));
    const all = envelopes.join("\n");
    writeFileSync("/private/tmp/claude-502/s/814091284379/qa17b/sentry-envelopes.txt", all);
    expect(envelopes.filter((e) => e.includes('"type":"event"'))).toHaveLength(2);
    for (const [name, value] of Object.entries(v)) expect({ name, found: all.includes(value) || all.includes(value.replace(/\D/g, "").slice(-7)) && /Phone/.test(name) }).toEqual({ name, found: false });
    expect(all).not.toContain(`user-${t}`);
    expect(all).toContain("booking failed for [email] at [number] with Bearer [redacted]");
    expect(all).toContain("for [email] [number] token=[redacted]");
    expect(all).toContain('"service":"qa17b"');
    expect(all).toContain("/api/v1/public/:slug/bookings");
  }, 30_000);
});

/* ---------------------------------------------------------------------------------------------- metrics */

describe("Prometheus labels: templates, never raw ids", () => {
  it("params, wildcards, prefixed plugins, errors, hook rejections and HEAD are all labelled by template", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "qa17b");
    app.get("/api/v1/qa17b/clients/:clientId/files/:fileId", async () => ({ ok: true }));
    app.get("/api/v1/qa17b/static/*", async () => "x");
    app.get("/api/v1/qa17b/boom/:id", async () => {
      throw new Error("boom");
    });
    await app.register(
      async (p) => {
        p.addHook("onRequest", async (_req, reply) => reply.code(401).send({ error: "no" }));
        p.get("/secure/:token", async () => ({ ok: true }));
      },
      { prefix: "/api/v1/qa17b" },
    );
    await app.ready();
    const ids = ["9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d", "1c2d3e4f-0000-4000-8000-00000000abcd", "tok_LIVE_7f3a9c", "asha@x.ca", "+14165550199", "deep/path/with/secret-file.png"];
    await app.inject({ method: "GET", url: `/api/v1/qa17b/clients/${ids[0]}/files/${ids[1]}?email=${encodeURIComponent(ids[3]!)}` });
    await app.inject({ method: "HEAD", url: `/api/v1/qa17b/clients/${ids[0]}/files/${ids[1]}` });
    await app.inject({ method: "GET", url: `/api/v1/qa17b/static/${ids[5]}` });
    await app.inject({ method: "GET", url: `/api/v1/qa17b/boom/${ids[0]}` });
    await app.inject({ method: "GET", url: `/api/v1/qa17b/secure/${ids[2]}` });
    await app.inject({ method: "GET", url: `/api/v1/qa17b/nope/${ids[4]}` });
    await app.inject({ method: "GET", url: `${METRICS_PATH}?debug=1` });
    const body = (await app.inject({ method: "GET", url: METRICS_PATH })).body;
    for (const id of ids) expect({ id, found: body.includes(id) || body.includes(encodeURIComponent(id)) }).toEqual({ id, found: false });
    const series = (route: string, method: string, code: string) => new RegExp(`http_request_duration_seconds_count\\{[^}]*method="${method}",route="${route.replace(/[/*]/g, (c) => `\\${c}`)}",status_code="${code}"[^}]*\\} \\d+`);
    expect(body).toMatch(series("/api/v1/qa17b/clients/:clientId/files/:fileId", "GET", "200"));
    expect(body).toMatch(series("/api/v1/qa17b/clients/:clientId/files/:fileId", "HEAD", "200"));
    expect(body).toMatch(series("/api/v1/qa17b/static/*", "GET", "200"));
    expect(body).toMatch(series("/api/v1/qa17b/boom/:id", "GET", "500"));
    expect(body).toMatch(series("/api/v1/qa17b/secure/:token", "GET", "401"));
    expect(body).toMatch(series("unmatched", "GET", "404"));
    // The scrape itself is never counted, with or without a query string.
    expect(body).not.toMatch(/route="\/api\/v1\/metrics/);
    expect(body).not.toContain("debug=1");
    await app.close();
  });

  it("an id flood never adds series: 500 distinct ids on one route and 500 unknown paths stay two series", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "qa17b");
    app.get("/api/v1/qa17b/flood/:id", async () => ({ ok: true }));
    await app.ready();
    const count = async () => (await metricsRegistry.getSingleMetricAsString("http_request_duration_seconds")).split("\n").filter((l) => l.startsWith("http_request_duration_seconds_count")).length;
    const before = await count();
    for (let i = 0; i < 500; i++) {
      await app.inject({ method: "GET", url: `/api/v1/qa17b/flood/${i}-${Math.random()}` });
      await app.inject({ method: "GET", url: `/scan/${i}/${Math.random()}` });
    }
    const after = await count();
    expect(after - before).toBeLessThanOrEqual(2);
    await app.close();
  }, 30_000);

  it("GET /metrics through a proxy (X-Forwarded-For or Forwarded) is a 404, directly it is served", async () => {
    const app = Fastify();
    registerHttpMetrics(app, "qa17b");
    await app.ready();
    expect((await app.inject({ method: "GET", url: METRICS_PATH })).statusCode).toBe(200);
    for (const headers of [{ "x-forwarded-for": "203.0.113.5" }, { forwarded: "for=203.0.113.5" }, { "x-forwarded-for": "" }]) {
      const r = await app.inject({ method: "GET", url: METRICS_PATH, headers });
      expect({ headers, status: r.statusCode, leaked: r.body.includes("http_request_duration_seconds") }).toEqual({ headers, status: 404, leaked: false });
    }
    const viaReal = await app.inject({ method: "GET", url: METRICS_PATH, headers: { "x-real-ip": "203.0.113.5" } });
    console.log(`[qa17b] probe: /metrics with only X-Real-IP -> ${viaReal.statusCode}`);
    await app.close();
  });

  it("metricsHistogram returns the same histogram for the same name, registered once; other labels or type throw", () => {
    expect(() => metricsHistogram({ name: "qa17b_probe_seconds", help: "QA", labelNames: ["other"], buckets: [1] })).not.toThrow();
    expect(() => metricsHistogram({ name: "qa17b_probe_seconds", help: "QA", labelNames: ["kind"], buckets: [1] })).toThrow(/different metric/);
    const a = metricsHistogram({ name: "qa17b_probe2_seconds", help: "QA", labelNames: ["kind"], buckets: [0.1, 1] });
    const b = metricsHistogram({ name: "qa17b_probe2_seconds", help: "QA again", labelNames: ["kind"], buckets: [0.5] });
    expect(b).toBe(a);
    a.observe({ kind: "x" }, 0.2);
    expect(metricsRegistry.getMetricsAsArray().filter((m) => m.name === "qa17b_probe2_seconds")).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------------------------ worker health */

/** A TCP relay to the local Redis that can be cut and restored, to make "Redis is down" real for the check. */
class Relay {
  private server?: TcpServer;
  private sockets = new Set<Socket>();
  port = 0;
  async up(): Promise<void> {
    this.server = createTcpServer((c) => {
      const r = connect(6379, "127.0.0.1");
      this.sockets.add(c).add(r);
      c.pipe(r).pipe(c);
      const end = () => (c.destroy(), r.destroy());
      c.on("error", end).on("close", end);
      r.on("error", end).on("close", end);
    });
    await new Promise<void>((res) => this.server!.listen(this.port, "127.0.0.1", res));
    this.port = (this.server.address() as AddressInfo).port;
  }
  async down(): Promise<void> {
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise((r) => this.server?.close(r));
  }
}

describe("worker health server with real checks (Redis cut and restored)", () => {
  const relay = new Relay();
  let server: Server;
  let base: string;
  beforeAll(async () => {
    await relay.up();
    server = await startHealthServer({
      port: 0,
      host: "127.0.0.1",
      version: "qa",
      checks: { postgres: postgresCheck(`postgresql://${userInfo().username}@localhost:5432/postgres`), redis: redisCheck(`redis://127.0.0.1:${relay.port}`) },
    });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise((r) => server.close(r));
    await relay.down().catch(() => undefined);
  });

  it("ready while Redis answers, 503 within the check timeout while it is down, ready again when it is back; health stays 200", async () => {
    let r = await fetch(`${base}/api/v1/ready`);
    expect(r.status).toBe(200);
    expect(await r.json()).toMatchObject({ status: "ok", checks: { postgres: { ok: true }, redis: { ok: true } } });

    await relay.down();
    const t0 = Date.now();
    r = await fetch(`${base}/api/v1/ready`);
    const ms = Date.now() - t0;
    expect(r.status).toBe(503);
    const body = (await r.json()) as { status: string; checks: Record<string, { ok: boolean; error?: string }> };
    expect(body).toMatchObject({ status: "degraded", checks: { postgres: { ok: true }, redis: { ok: false } } });
    expect(body.checks.redis!.error).toBeTruthy();
    expect(ms).toBeLessThan(3000);
    expect((await fetch(`${base}/api/v1/health`)).status).toBe(200);
    // Still 503 a second time (no cached "ok").
    expect((await fetch(`${base}/api/v1/ready`)).status).toBe(503);

    await relay.up(); // same port again
    let back = 0;
    for (let i = 0; i < 20 && back !== 200; i++) {
      back = (await fetch(`${base}/api/v1/ready`)).status;
      if (back !== 200) await new Promise((res) => setTimeout(res, 100));
    }
    expect(back).toBe(200);
  }, 30_000);

  it("a hanging dependency is cut off by the check timeout (not a hung probe)", async () => {
    // A TCP server that accepts and never answers: Redis "up" but not responding.
    const open = new Set<Socket>();
    // Reads (and drops) what the client sends, so it sees the client close its end; it never answers.
    const silent = createTcpServer((c) => (open.add(c), c.on("close", () => open.delete(c)), c.resume()));
    await new Promise<void>((res) => silent.listen(0, "127.0.0.1", res));
    const s2 = await startHealthServer({ port: 0, host: "127.0.0.1", version: "qa", checks: { redis: redisCheck(`redis://127.0.0.1:${(silent.address() as AddressInfo).port}`) } });
    try {
      const t0 = Date.now();
      const r = await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/api/v1/ready`);
      expect(r.status).toBe(503);
      expect(Date.now() - t0).toBeLessThan(3500);
      // Three more probes (Docker asks every 15 s), then: does each timed-out check leave its connection open?
      for (let i = 0; i < 3; i++) await fetch(`http://127.0.0.1:${(s2.address() as AddressInfo).port}/api/v1/ready`);
      await new Promise((res) => setTimeout(res, 3000));
      console.log(`[qa17b] connections left open to a hanging Redis after 4 timed-out readiness probes: ${open.size}`);
      expect(open.size).toBe(0);
    } finally {
      for (const c of open) c.destroy();
      await new Promise((r) => s2.close(r));
      await new Promise((r) => silent.close(r));
    }
  }, 30_000);

  it("query strings and HEAD don't change the answer; unknown paths and other methods are refused", async () => {
    expect((await fetch(`${base}/api/v1/ready?x=1`)).status).toBe(200);
    expect((await fetch(`${base}/api/v1/health`, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(`${base}/api/v1/metrics/`)).status).toBe(404);
    expect((await fetch(`${base}/api/v1/ready`, { method: "DELETE" })).status).toBe(405);
  });
});
