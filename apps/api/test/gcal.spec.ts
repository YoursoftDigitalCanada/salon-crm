// Google Calendar two-way sync per stylist (PLAN.md §C, §7 `POST /staff/:id/gcal/connect`, `/webhooks/gcal`, §9 gcal.sync),
// against a local fake of Google's OAuth, Calendar v3 and revoke endpoints (no Google account needed).
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { at, bookIn, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness } from "./support";

interface FakeEvent {
  id: string;
  status: string;
  summary?: string;
  description?: string;
  location?: string;
  transparency?: string;
  start: { dateTime?: string; date?: string; timeZone?: string };
  end: { dateTime?: string; date?: string; timeZone?: string };
  extendedProperties?: { private?: Record<string, string> };
}
interface Account {
  events: Map<string, FakeEvent>;
  channels: { id: string; token: string; address: string; resourceId: string }[];
}

/** One fake Google account per refresh token; the access token is "at-<refresh token>". */
const accounts = new Map<string, Account>();
const codes = new Map<string, { refresh: string; scope: string }>();
const revoked = new Set<string>();
const log: string[] = [];
let watchRefused = false;
let lastAuthCodeRequest: URLSearchParams | null = null;
let fake: Server;
let base = "";

const account = (refresh: string) => {
  let a = accounts.get(refresh);
  if (!a) accounts.set(refresh, (a = { events: new Map(), channels: [] }));
  return a;
};
function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let b = "";
    req.on("data", (c) => (b += c));
    req.on("end", () => resolve(b));
  });
}
const json = (res: ServerResponse, status: number, body?: unknown) =>
  res
    .writeHead(status, { "content-type": "application/json" })
    .end(body === undefined ? "" : JSON.stringify(body));

beforeAll(async () => {
  fake = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://fake");
      const body = await readBody(req);
      log.push(`${req.method} ${url.pathname}`);
      if (url.pathname === "/token") {
        const f = new URLSearchParams(body);
        if (f.get("client_secret") !== "fake-secret")
          return json(res, 401, { error: "invalid_client" });
        if (f.get("grant_type") === "authorization_code") {
          lastAuthCodeRequest = f;
          const c = codes.get(f.get("code") ?? "");
          if (!c || !f.get("code_verifier")) return json(res, 400, { error: "invalid_grant" });
          codes.delete(f.get("code")!);
          return json(res, 200, {
            access_token: `at-${c.refresh}`,
            refresh_token: c.refresh,
            expires_in: 3599,
            scope: c.scope,
            token_type: "Bearer",
          });
        }
        const r = f.get("refresh_token") ?? "";
        if (revoked.has(r) || !accounts.has(r)) return json(res, 400, { error: "invalid_grant" });
        return json(res, 200, { access_token: `at-${r}`, expires_in: 3599, token_type: "Bearer" });
      }
      if (url.pathname === "/revoke") {
        revoked.add(new URLSearchParams(body).get("token") ?? "");
        return json(res, 200, {});
      }
      const refresh = (req.headers.authorization ?? "").replace("Bearer at-", "");
      const acct = accounts.get(refresh);
      if (!acct || revoked.has(refresh))
        return json(res, 401, { error: { message: "Invalid Credentials" } });
      if (url.pathname === "/cal/channels/stop" && req.method === "POST") {
        const { id } = JSON.parse(body) as { id: string };
        acct.channels = acct.channels.filter((c) => c.id !== id);
        return json(res, 204);
      }
      if (url.pathname === "/cal/calendars/primary/events/watch" && req.method === "POST") {
        if (watchRefused)
          return json(res, 400, { error: { message: "WebHook callback must be HTTPS" } });
        const w = JSON.parse(body) as { id: string; token: string; address: string; type: string };
        const resourceId = `res-${acct.channels.length + 1}-${Math.random().toString(36).slice(2, 8)}`;
        acct.channels.push({ id: w.id, token: w.token, address: w.address, resourceId });
        return json(res, 200, {
          kind: "api#channel",
          id: w.id,
          resourceId,
          expiration: String(Date.now() + 7 * 86_400_000),
        });
      }
      if (url.pathname === "/cal/calendars/primary/events" && req.method === "GET") {
        const lo = Date.parse(url.searchParams.get("timeMin")!);
        const hi = Date.parse(url.searchParams.get("timeMax")!);
        const items = [...acct.events.values()].filter((e) => {
          if (e.status === "cancelled") return false;
          const s = Date.parse(e.start.dateTime ?? `${e.start.date}T00:00:00Z`);
          const en = Date.parse(e.end.dateTime ?? `${e.end.date}T00:00:00Z`);
          return s < hi && en > lo;
        });
        return json(res, 200, { kind: "calendar#events", timeZone: "Asia/Kolkata", items });
      }
      if (url.pathname === "/cal/calendars/primary/events" && req.method === "POST") {
        const e = JSON.parse(body) as FakeEvent;
        if (acct.events.has(e.id))
          return json(res, 409, { error: { message: "The requested identifier already exists." } });
        acct.events.set(e.id, { ...e, status: e.status ?? "confirmed" });
        return json(res, 200, acct.events.get(e.id));
      }
      const m = /^\/cal\/calendars\/primary\/events\/([a-v0-9]+)$/.exec(url.pathname);
      if (m) {
        const e = acct.events.get(m[1]!);
        if (req.method === "PUT") {
          if (!e) return json(res, 404, { error: { message: "Not Found" } });
          acct.events.set(e.id, { ...(JSON.parse(body) as FakeEvent), id: e.id });
          return json(res, 200, acct.events.get(e.id));
        }
        if (req.method === "DELETE") {
          if (!e) return json(res, 404, { error: { message: "Not Found" } });
          if (e.status === "cancelled")
            return json(res, 410, { error: { message: "Resource has been deleted" } });
          e.status = "cancelled";
          return json(res, 204);
        }
      }
      json(res, 404, { error: { message: "no such fake route" } });
    })();
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((r) => fake.close(() => r())));

/** Jobs run in the background: wait for what they should lead to. */
async function eventually<T>(
  fn: () => Promise<T> | T,
  ok: (v: T) => boolean,
  ms = 10_000,
): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 50));
    v = await fn();
  }
  if (!ok(v)) throw new Error(`timed out; last value: ${JSON.stringify(v)}`);
  return v;
}

const TUESDAY = nextWeekday(2);
const live = (a: Account) => [...a.events.values()].filter((e) => e.status !== "cancelled");
const foreign = (
  a: Account,
  id: string,
  from: string,
  to: string,
  extra: Partial<FakeEvent> = {},
) =>
  a.events.set(id, {
    id,
    status: "confirmed",
    summary: "Dentist",
    start: { dateTime: from },
    end: { dateTime: to },
    ...extra,
  });

describe("Google Calendar sync, not configured", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness();
  });
  afterAll(() => h.close());

  it("says so; connecting is 503 OAUTH_NOT_CONFIGURED; booking still works", async () => {
    const s = await salonIn(h);
    expect((await call(h, "GET", `/staff/${s.staff[0]}/gcal`, { token: s.token })).body).toEqual({
      configured: false,
      connected: false,
      calendarId: null,
      syncedAt: null,
      live: false,
      error: null,
    });
    const r = await call(h, "POST", `/staff/${s.staff[0]}/gcal/connect`, { token: s.token });
    expect(r.status).toBe(503);
    expect(r.body.error.code).toBe("OAUTH_NOT_CONFIGURED");
    const cb = await call(h, "GET", "/gcal/callback?code=x&state=y");
    expect(cb.status).toBe(302);
    expect(String(cb.headers.location)).toBe("http://localhost:5173/settings/staff?gcal=failed");
  });
});

describe("Google Calendar sync (fake Google)", () => {
  let h: Harness;
  beforeAll(async () => {
    h = await openHarness({
      GOOGLE_CLIENT_ID: "fake-client",
      GOOGLE_CLIENT_SECRET: "fake-secret",
      GOOGLE_AUTH_URL: `${base}/authorize`,
      GOOGLE_TOKEN_URL: `${base}/token`,
      GOOGLE_REVOKE_URL: `${base}/revoke`,
      GOOGLE_CALENDAR_API_URL: `${base}/cal`,
    });
  });
  afterAll(() => h.close());
  beforeEach(() => {
    watchRefused = false;
  });

  const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
  const book = bookIn(() => h);
  const status = (s: Salon, staffId: string) =>
    call(h, "GET", `/staff/${staffId}/gcal`, { token: s.token });
  async function start(s: Salon, staffId: string, token = s.token) {
    const r = await call(h, "POST", `/staff/${staffId}/gcal/connect`, { token });
    expect(r.status).toBe(200);
    return new URL(r.body.url as string);
  }
  /** Google's consent page said yes: its redirect back to us. */
  async function consent(
    state: string,
    refresh: string,
    scope = "https://www.googleapis.com/auth/calendar.events",
  ) {
    const code = `code-${Math.random().toString(36).slice(2)}`;
    codes.set(code, { refresh, scope });
    account(refresh);
    return call(h, "GET", `/gcal/callback?code=${code}&state=${state}`);
  }
  async function connected(s: Salon, staffId: string) {
    const refresh = `rt-${Math.random().toString(36).slice(2)}`;
    const acct = account(refresh);
    const loc = await start(s, staffId);
    const r = await consent(loc.searchParams.get("state")!, refresh);
    expect(String(r.headers.location)).toBe(
      `http://localhost:5173/settings/staff?gcal=connected&staff=${staffId}`,
    );
    await eventually(() => status(s, staffId).then((x) => x.body.syncedAt), Boolean);
    return { refresh, acct };
  }
  const client = async (s: Salon, firstName: string) =>
    (
      await call(h, "POST", "/clients", {
        token: s.token,
        body: { firstName, lastName: "Rao", phone: "+919812345678" },
      })
    ).body.id as string;
  const slotTimes = async (s: Salon, staffId: string) =>
    (
      (
        await call(
          h,
          "GET",
          `/availability?serviceIds=${s.svc.cut}&staffId=${staffId}&date=${TUESDAY}`,
          { token: s.token },
        )
      ).body.slots as { time: string }[]
    ).map((x) => x.time);

  it("connect: Google's consent page with offline access, PKCE and our callback; the token is kept encrypted; audited", async () => {
    const s = await salonIn(h);
    const loc = await start(s, s.staff[0]!);
    expect(`${loc.origin}${loc.pathname}`).toBe(`${base}/authorize`);
    expect(loc.searchParams.get("client_id")).toBe("fake-client");
    expect(loc.searchParams.get("redirect_uri")).toBe("http://api.test/api/v1/gcal/callback");
    expect(loc.searchParams.get("scope")).toBe("https://www.googleapis.com/auth/calendar.events");
    expect(loc.searchParams.get("access_type")).toBe("offline");
    expect(loc.searchParams.get("prompt")).toBe("consent");
    expect(loc.searchParams.get("code_challenge_method")).toBe("S256");

    const refresh = `rt-secret-${Date.now()}`;
    const r = await consent(loc.searchParams.get("state")!, refresh);
    expect(r.status).toBe(302);
    expect(String(r.headers.location)).toBe(
      `http://localhost:5173/settings/staff?gcal=connected&staff=${s.staff[0]}`,
    );
    expect(
      createHash("sha256").update(lastAuthCodeRequest!.get("code_verifier")!).digest("base64url"),
    ).toBe(loc.searchParams.get("code_challenge"));
    const row = (
      await q("SELECT gcal_refresh_token_enc, gcal_calendar_id FROM staff WHERE id = $1", [
        s.staff[0],
      ])
    )[0];
    expect(row.gcal_refresh_token_enc).toBeTruthy();
    expect(row.gcal_refresh_token_enc).not.toContain(refresh);
    expect(row.gcal_calendar_id).toBe("primary");
    const st = await eventually(
      () => status(s, s.staff[0]!).then((x) => x.body),
      (b) => Boolean(b.syncedAt),
    );
    expect(st).toMatchObject({
      configured: true,
      connected: true,
      calendarId: "primary",
      live: true,
      error: null,
    });
    // the watch channel points at our webhook
    expect(accounts.get(refresh)!.channels).toEqual([
      expect.objectContaining({ address: "http://api.test/api/v1/webhooks/gcal" }),
    ]);
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'staff.gcal%'",
      [s.staff[0]],
    );
    expect(audit.map((x) => x.action)).toEqual(["staff.gcal.connect"]);

    // the same state can't be used twice
    const again = await consent(loc.searchParams.get("state")!, "rt-other");
    expect(String(again.headers.location)).toBe(
      "http://localhost:5173/settings/staff?gcal=expired",
    );
  });

  it("the consent page said no, the calendar box was unticked, the code was bad, or the link went stale", async () => {
    const s = await salonIn(h);
    const id = s.staff[0]!;
    const denied = await call(
      h,
      "GET",
      `/gcal/callback?error=access_denied&state=${(await start(s, id)).searchParams.get("state")}`,
    );
    expect(String(denied.headers.location)).toBe(
      `http://localhost:5173/settings/staff?gcal=denied&staff=${id}`,
    );
    const unticked = await consent(
      (await start(s, id)).searchParams.get("state")!,
      "rt-x",
      "openid",
    );
    expect(String(unticked.headers.location)).toBe(
      `http://localhost:5173/settings/staff?gcal=denied&staff=${id}`,
    );
    const bad = await call(
      h,
      "GET",
      `/gcal/callback?code=nope&state=${(await start(s, id)).searchParams.get("state")}`,
    );
    expect(String(bad.headers.location)).toBe(
      `http://localhost:5173/settings/staff?gcal=failed&staff=${id}`,
    );
    for (const url of [
      "/gcal/callback?code=x&state=made-up",
      "/gcal/callback?code=x",
      "/gcal/callback",
    ])
      expect(String((await call(h, "GET", url)).headers.location)).toMatch(
        /gcal=(expired|failed)$/,
      );
    expect((await status(s, id)).body.connected).toBe(false);
  });

  it("our bookings go to the stylist's calendar: booked, moved, handed on, cancelled; names only, nothing private", async () => {
    const s = await salonIn(h);
    // booked before connecting: copied over when the calendar is connected
    const ann = await client(s, "Ann");
    const before = (
      await book(s, {
        clientId: ann,
        serviceIds: [s.svc.cut],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "10:00"),
        notes: "Short please",
        internalNotes: "Pays late",
      })
    ).body;
    const { acct } = await connected(s, s.staff[0]!);
    const first = await eventually(
      () => live(acct),
      (l) => l.length === 1,
    );
    expect(first[0]).toMatchObject({
      summary: "Cut · Ann Rao",
      description: `Booking ${before.refCode}\nShort please`,
      start: { dateTime: at(TUESDAY, "10:00"), timeZone: "Asia/Kolkata" },
      extendedProperties: { private: { salonCrm: "1" } },
    });
    expect(JSON.stringify(first)).not.toContain("Pays late");
    expect(JSON.stringify(first)).not.toContain("9812345678");

    const later = (
      await book(s, {
        serviceIds: [s.svc.colour],
        staffId: s.staff[0],
        startsAt: at(TUESDAY, "14:00"),
      })
    ).body;
    await eventually(
      () => live(acct),
      (l) => l.length === 2,
    );
    // moved: the same event, new time
    expect(
      (
        await call(h, "PATCH", `/appointments/${later.id}/move`, {
          token: s.token,
          body: { startsAt: at(TUESDAY, "15:00") },
        })
      ).status,
    ).toBe(200);
    await eventually(
      () => live(acct).find((e) => e.summary === "Colour")?.start.dateTime,
      (v) => v === at(TUESDAY, "15:00"),
    );
    expect(live(acct)).toHaveLength(2);
    // handed to Bela (not connected): it leaves Asha's calendar
    expect(
      (
        await call(h, "PATCH", `/appointments/${later.id}/move`, {
          token: s.token,
          body: { startsAt: at(TUESDAY, "15:00"), staffId: s.staff[1] },
        })
      ).status,
    ).toBe(200);
    await eventually(
      () => live(acct),
      (l) => l.length === 1,
    );
    // cancelled: removed
    await call(h, "POST", `/appointments/${before.id}/cancel`, {
      token: s.token,
      body: { reason: "Ill" },
    });
    await eventually(
      () => live(acct),
      (l) => l.length === 0,
    );
    // The pointer is cleared just after the event is deleted (a second write): wait for it too.
    const ptr = await eventually(
      () => q("SELECT gcal_event_id FROM appointment_items WHERE appointment_id = $1", [before.id]),
      (rows) => rows[0].gcal_event_id === null,
    );
    expect(ptr[0].gcal_event_id).toBeNull();
  });

  it("a series goes over whole; a class shows once with its places and goes when cancelled", async () => {
    const s = await salonIn(h);
    const { acct } = await connected(s, s.staff[0]!);
    const series = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "11:00"),
      repeat: { every: 1, unit: "week", count: 3 },
    });
    expect(series.status).toBe(201);
    await eventually(
      () => live(acct),
      (l) => l.length === 3,
    );
    await call(h, "POST", `/appointments/${series.body.id}/cancel`, {
      token: s.token,
      body: { scope: "following" },
    });
    await eventually(
      () => live(acct),
      (l) => l.length === 0,
    );

    const cls = (
      await call(h, "POST", "/classes", {
        token: s.token,
        body: { serviceId: s.svc.yoga, staffId: s.staff[0], startsAt: at(TUESDAY, "16:00") },
      })
    ).body;
    await eventually(
      () => live(acct).map((e) => e.summary),
      (v) => v.includes("Group class (class, 0/2)"),
    );
    await call(h, "POST", `/classes/${cls.id}/attendees`, {
      token: s.token,
      body: { clientId: await client(s, "Bo") },
    });
    await eventually(
      () => live(acct).map((e) => e.summary),
      (v) => v.length === 1 && v[0] === "Group class (class, 1/2)",
    );
    expect((await call(h, "DELETE", `/classes/${cls.id}`, { token: s.token })).status).toBeLessThan(
      300,
    );
    await eventually(
      () => live(acct),
      (l) => l.length === 0,
    );
  });

  it("the stylist's own Google events are busy time: no slots and no booking there; free and all-day free ones don't count", async () => {
    const s = await salonIn(h);
    const refresh = `rt-${Math.random().toString(36).slice(2)}`;
    const acct = account(refresh);
    foreign(acct, "dentist1", at(TUESDAY, "12:00"), at(TUESDAY, "13:00"));
    foreign(acct, "reminder1", at(TUESDAY, "14:00"), at(TUESDAY, "15:00"), {
      transparency: "transparent",
    });
    foreign(acct, "holiday1", "", "", {
      start: { date: TUESDAY },
      end: { date: TUESDAY },
      transparency: "transparent",
    });
    expect(await slotTimes(s, s.staff[0]!)).toContain("12:00");
    const loc = await start(s, s.staff[0]!);
    await consent(loc.searchParams.get("state")!, refresh);
    await eventually(
      () => slotTimes(s, s.staff[0]!),
      (t) => !t.includes("12:00"),
    );
    const times = await slotTimes(s, s.staff[0]!);
    expect(times).not.toContain("11:45"); // a 30-minute cut would run into it
    expect(times).toContain("11:30");
    expect(times).toContain("13:00");
    expect(times).toContain("14:00"); // marked free in Google
    expect(await slotTimes(s, s.staff[1]!)).toContain("12:00"); // Bela isn't affected
    const r = await book(s, {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "12:00"),
    });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("SLOT_TAKEN");
    // our own events never come back as busy time
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "16:00") });
    await eventually(
      () => live(acct).filter((e) => e.extendedProperties?.private?.salonCrm).length,
      (n) => n === 1,
    );
    const blocks = await q("SELECT starts_at FROM staff_busy_blocks WHERE staff_id = $1", [
      s.staff[0],
    ]);
    expect(blocks.map((b) => (b.starts_at as Date).toISOString())).toEqual([at(TUESDAY, "12:00")]);
    // an opaque all-day event takes the whole day (in the calendar's zone)
    foreign(acct, "offsite", "", "", { start: { date: TUESDAY }, end: { date: nextDay(TUESDAY) } });
    const ch = acct.channels[0]!;
    // (the secret token is ours to know: the test reads it from the fake, as Google would send it)
    expect(
      (await call(h, "POST", "/webhooks/gcal", { headers: notice(ch, "exists"), origin: null }))
        .status,
    ).toBe(200);
    await eventually(
      () => slotTimes(s, s.staff[0]!),
      (t) => t.length === 0,
    );
  });

  it("webhook: forged, unknown and malformed channels are 404; 'sync' only says hello; a change is read again", async () => {
    const s = await salonIn(h);
    const { acct } = await connected(s, s.staff[0]!);
    const ch = acct.channels[0]!;
    const post = (headers: Record<string, string>) =>
      call(h, "POST", "/webhooks/gcal", { headers, origin: null });
    expect((await post({ ...notice(ch, "exists"), "x-goog-channel-token": "wrong" })).status).toBe(
      404,
    );
    expect(
      (await post({ ...notice(ch, "exists"), "x-goog-resource-id": "res-someone-else" })).status,
    ).toBe(404);
    expect(
      (
        await post({
          ...notice(ch, "exists"),
          "x-goog-channel-id": "6f1b2c4e-1111-4222-8333-944455556666",
        })
      ).status,
    ).toBe(404);
    expect(
      (await post({ ...notice(ch, "exists"), "x-goog-channel-id": "not-a-uuid" })).status,
    ).toBe(404);
    expect((await post({})).status).toBe(404);

    foreign(acct, "gym1", at(TUESDAY, "17:00"), at(TUESDAY, "18:00"));
    expect((await post(notice(ch, "sync"))).status).toBe(200);
    await new Promise((r) => setTimeout(r, 1500));
    expect(await slotTimes(s, s.staff[0]!)).toContain("17:00"); // not read for a "sync"
    expect((await post(notice(ch, "exists"))).status).toBe(200);
    await eventually(
      () => slotTimes(s, s.staff[0]!),
      (t) => !t.includes("17:00"),
    );
  });

  it("when Google won't open a watch channel the calendar is still synced (read every 30 min)", async () => {
    watchRefused = true;
    const s = await salonIn(h);
    const { acct } = await connected(s, s.staff[0]!);
    expect((await status(s, s.staff[0]!)).body).toMatchObject({
      connected: true,
      live: false,
      error: null,
    });
    expect(acct.channels).toHaveLength(0);
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00") });
    await eventually(
      () => live(acct),
      (l) => l.length === 1,
    );
  });

  it("access withdrawn in Google: the connection is cleared and settings say so; busy blocks go", async () => {
    const s = await salonIn(h);
    const { refresh, acct } = await connected(s, s.staff[0]!);
    foreign(acct, "x1", at(TUESDAY, "12:00"), at(TUESDAY, "13:00"));
    await call(h, "POST", "/webhooks/gcal", {
      headers: notice(acct.channels[0]!, "exists"),
      origin: null,
    });
    await eventually(
      () => slotTimes(s, s.staff[0]!),
      (t) => !t.includes("12:00"),
    );
    revoked.add(refresh);
    await h.redis.del(`gcal:at:${s.staff[0]}`); // the cached access token has run out
    await book(s, { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, "10:00") });
    const st = await eventually(
      () => status(s, s.staff[0]!).then((x) => x.body),
      (b) => !b.connected,
    );
    expect(st.error).toBe("Google stopped accepting our access. Connect the calendar again.");
    expect(await slotTimes(s, s.staff[0]!)).toContain("12:00");
    const audit = await q(
      "SELECT action, user_id FROM audit_logs WHERE entity_id = $1 AND action = 'staff.gcal.lost'",
      [s.staff[0]],
    );
    expect(audit).toEqual([{ action: "staff.gcal.lost", user_id: null }]);
  });

  it("disconnect: the channel is stopped, our access given back, busy blocks cleared; twice is fine; audited", async () => {
    const s = await salonIn(h);
    const { refresh, acct } = await connected(s, s.staff[0]!);
    foreign(acct, "x2", at(TUESDAY, "12:00"), at(TUESDAY, "13:00"));
    await call(h, "POST", "/webhooks/gcal", {
      headers: notice(acct.channels[0]!, "exists"),
      origin: null,
    });
    await eventually(
      () => slotTimes(s, s.staff[0]!),
      (t) => !t.includes("12:00"),
    );
    const ch = acct.channels[0]!;
    expect((await call(h, "DELETE", `/staff/${s.staff[0]}/gcal`, { token: s.token })).status).toBe(
      204,
    );
    expect(acct.channels).toHaveLength(0);
    expect(revoked.has(refresh)).toBe(true);
    expect((await status(s, s.staff[0]!)).body).toMatchObject({ connected: false, live: false });
    expect(await slotTimes(s, s.staff[0]!)).toContain("12:00");
    expect(
      (await call(h, "POST", "/webhooks/gcal", { headers: notice(ch, "exists"), origin: null }))
        .status,
    ).toBe(404);
    expect((await call(h, "DELETE", `/staff/${s.staff[0]}/gcal`, { token: s.token })).status).toBe(
      204,
    );
    const row = (
      await q("SELECT gcal_refresh_token_enc, gcal_channel_id FROM staff WHERE id = $1", [
        s.staff[0],
      ])
    )[0];
    expect(row).toEqual({ gcal_refresh_token_enc: null, gcal_channel_id: null });
    const audit = await q(
      "SELECT action FROM audit_logs WHERE entity_id = $1 AND action LIKE 'staff.gcal%' ORDER BY created_at",
      [s.staff[0]],
    );
    expect(audit.map((x) => x.action)).toEqual(["staff.gcal.connect", "staff.gcal.disconnect"]);
  });

  it("a stylist connects only their own calendar; the front desk can't; signed out 401; another salon 404", async () => {
    const s = await salonIn(h);
    const stylist = await joinAs(h, s.token, "staff");
    const member = (
      (await call(h, "GET", "/members", { token: s.token })).body.data as {
        id: string;
        email: string;
      }[]
    ).find((m) => m.email === stylist.email)!.id;
    await call(h, "PATCH", `/staff/${s.staff[0]}`, { token: s.token, body: { memberId: member } });
    expect(
      (await call(h, "POST", `/staff/${s.staff[0]}/gcal/connect`, { token: stylist.token })).status,
    ).toBe(200);
    expect(
      (await call(h, "GET", `/staff/${s.staff[0]}/gcal`, { token: stylist.token })).status,
    ).toBe(200);
    for (const [m, u] of [
      ["POST", `/staff/${s.staff[1]}/gcal/connect`],
      ["GET", `/staff/${s.staff[1]}/gcal`],
      ["DELETE", `/staff/${s.staff[1]}/gcal`],
    ] as const)
      expect((await call(h, m, u, { token: stylist.token })).status).toBe(403);
    const desk = await joinAs(h, s.token, "receptionist");
    expect(
      (await call(h, "POST", `/staff/${s.staff[1]}/gcal/connect`, { token: desk.token })).status,
    ).toBe(403);
    expect((await call(h, "POST", `/staff/${s.staff[1]}/gcal/connect`)).status).toBe(401);
    expect((await call(h, "GET", `/staff/not-a-uuid/gcal`, { token: s.token })).status).toBe(400);
    await q("UPDATE staff SET deleted_at = now() WHERE id = $1", [s.staff[1]]);
    expect((await call(h, "GET", `/staff/${s.staff[1]}/gcal`, { token: s.token })).status).toBe(
      404,
    );

    const other = await salonIn(h);
    await expectIsolated(h, other.token, [
      { method: "GET", url: `/staff/${s.staff[0]}/gcal` },
      { method: "POST", url: `/staff/${s.staff[0]}/gcal/connect` },
      { method: "DELETE", url: `/staff/${s.staff[0]}/gcal` },
    ]);
  });
});

function notice(
  ch: { id: string; token: string; resourceId: string },
  state: string,
): Record<string, string> {
  return {
    "x-goog-channel-id": ch.id,
    "x-goog-channel-token": ch.token,
    "x-goog-resource-id": ch.resourceId,
    "x-goog-resource-state": state,
    "x-goog-message-number": "1",
  };
}
function nextDay(d: string) {
  return new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
}
