// Phase 11 (PLAN.md §2I "package expiry, membership renewal" nudges; review log #67): the ready-made "Package running
// out" and "Membership ending" workflows. N days (7 by default, 1 to 60) before a client's package with sessions left
// expires, or before the last paid period of their membership ends, from 09:00 in the salon's zone, once per package or
// period. They are factual notices about the client's own package or membership (CASL s.6(6)(d)): no consent needed,
// but they name the salon with an unsubscribe (s.6(2)) and don't go to a client who unsubscribed.
import { type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, openHarness } from "./support";
import { WorkflowsService } from "../src/modules/messaging/workflows.service";

let h: Harness;
let wf: WorkflowsService;
beforeAll(async () => {
  h = await openHarness();
  wf = h.app.get(WorkflowsService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9195${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
/** An instant at a local time in India (the test salons' zone). */
const ist = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+05:30`);
const TODAY = "2027-06-10";
const NOW = ist(TODAY, "11:00");

type Flow = { id: string; presetKey: string | null; triggerConfig: { days?: number } };
const preset = async (s: Salon, key: string) => ((await call(h, "GET", "/workflows", { token: s.token })).body.data as Flow[]).find((f) => f.presetKey === key)!;
const turnOn = async (s: Salon, id: string) => expect((await call(h, "PATCH", `/workflows/${id}/active`, { token: s.token, body: { isActive: true } })).status).toBe(200);
async function client(s: Salon, body: Record<string, unknown> = {}) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", phone: phone(), ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const sent = (s: Salon, event: string, clientId: string) =>
  q("SELECT channel, body FROM notification_log WHERE tenant_id = $1 AND event = $2 AND client_id = $3 ORDER BY created_at", [s.tenantId, event, clientId]) as Promise<{ channel: string; body: string }[]>;
const runsOf = (s: Salon, id: string) =>
  call(h, "GET", `/workflows/${id}/runs`, { token: s.token }).then((r) => r.body.data as { client: { id: string; name: string } | null; log: { outcome: string; detail?: string }[] }[]);

/** A package "5 Haircuts" sold to the client: `left` sessions still to use, ending at `ends` (null: never). */
async function pack(s: Salon, clientId: string, ends: number | null, left: number, opts: { deleted?: boolean } = {}) {
  const [p] = await q("INSERT INTO packages (tenant_id, name, price, validity_days, items) VALUES ($1, '5 Haircuts', 2000, 90, $2) RETURNING id", [s.tenantId, JSON.stringify([{ serviceId: s.svc.cut, qty: 5 }])]);
  const remaining = [{ serviceId: s.svc.cut, name: "Cut", total: 5, left }];
  const [cp] = await q("INSERT INTO client_packages (tenant_id, client_id, package_id, remaining, expires_at, deleted_at) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [
    s.tenantId,
    clientId,
    p.id,
    JSON.stringify(remaining),
    ends === null ? null : new Date(ends),
    opts.deleted ? new Date() : null,
  ]);
  return cp.id as string;
}
/** A "Gold" membership period for the client, from `from` to `to`. */
async function plan(s: Salon) {
  const [p] = await q("INSERT INTO membership_plans (tenant_id, name, price, interval) VALUES ($1, 'Gold', 1500, 'month') RETURNING id", [s.tenantId]);
  return p.id as string;
}
async function member(s: Salon, clientId: string, planId: string, from: number, to: number, status = "active") {
  const [m] = await q("INSERT INTO client_memberships (tenant_id, client_id, plan_id, status, starts_at, current_period_end) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id", [
    s.tenantId,
    clientId,
    planId,
    status,
    new Date(from),
    new Date(to),
  ]);
  return m.id as string;
}

describe("package running out", () => {
  it("7 days before a package with sessions left expires, from 09:00 local, once; not used up, expired, refunded or far off", async () => {
    const s = await salonIn(h);
    const wfp = await preset(s, "package_expiring");
    expect(wfp.triggerConfig).toEqual({ days: 7 });
    await turnOn(s, wfp.id);
    const soon = await client(s);
    await pack(s, soon, ist("2027-06-15", "18:00"), 2); // 5 days
    const edge = await client(s);
    await pack(s, edge, ist("2027-06-17", "23:30"), 1); // the 7th day, late evening
    const far = await client(s);
    await pack(s, far, ist("2027-06-18", "10:00"), 3); // 8 days
    const usedUp = await client(s);
    await pack(s, usedUp, ist("2027-06-14", "18:00"), 0);
    const expired = await client(s);
    await pack(s, expired, ist(TODAY, "10:00"), 2); // ended this morning
    const refunded = await client(s);
    await pack(s, refunded, ist("2027-06-14", "18:00"), 2, { deleted: true });
    const forever = await client(s);
    await pack(s, forever, null, 2);

    await wf.daily(ist(TODAY, "08:30"));
    expect(await sent(s, "package_expiring", soon)).toEqual([]);
    await wf.daily(NOW);
    const m = await sent(s, "package_expiring", soon);
    // A client with no opt-in and no purchase (no consent to marketing): a notice about their package still goes.
    expect(m.map((x) => x.channel)).toEqual(["sms"]);
    expect(m[0]!.body).toMatch(/^Hi Maya, your 5 Haircuts at .+ ends on .*15 June.* and you still have 2 sessions\. Book soon/);
    expect(m[0]!.body).toMatch(/\nUnsubscribe: /);
    expect((await sent(s, "package_expiring", edge))[0]!.body).toMatch(/you still have 1 session\./);
    for (const c of [far, usedUp, expired, refunded, forever]) expect(await sent(s, "package_expiring", c)).toEqual([]);
    // The run log names the client.
    const runs = await runsOf(s, wfp.id);
    expect(runs.map((r) => r.client?.id).sort()).toEqual([soon, edge].sort());
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["sent", "sms"], ["done", undefined]]);

    // The next day: still once per package; the one 8 days off is now within the week.
    await wf.daily(ist("2027-06-11", "11:00"));
    expect(await sent(s, "package_expiring", soon)).toHaveLength(1);
    expect(await sent(s, "package_expiring", far)).toHaveLength(1);
  });

  it("not to a client who unsubscribed; the days can be set from 1 to 60; the reminder only follows its own trigger", async () => {
    const s = await salonIn(h);
    const wfp = await preset(s, "package_expiring");
    await turnOn(s, wfp.id);
    const gone = await client(s);
    await q("UPDATE clients SET marketing_unsubscribed_at = now() WHERE id = $1", [gone]);
    await pack(s, gone, ist("2027-06-14", "18:00"), 2);
    await wf.daily(NOW);
    expect(await sent(s, "package_expiring", gone)).toEqual([]);
    expect((await runsOf(s, wfp.id))[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "no_consent"], ["done", undefined]]);

    const body = (days: unknown, event = "package_expiring", triggerType = "client.package_expiring") => ({ name: "P", triggerType, triggerConfig: { days }, steps: [{ type: "send_message", event }] });
    for (const d of [undefined, 0, 61]) {
      const r = await call(h, "POST", "/workflows", { token: s.token, body: body(d) });
      expect(r.status).toBe(400);
      expect(r.body.error.fields).toEqual({ "triggerConfig.days": ["How many days before: 1 to 60"] });
    }
    const ok = await call(h, "POST", "/workflows", { token: s.token, body: body(30) });
    expect(ok.status).toBe(201);
    expect(ok.body.triggerConfig).toEqual({ days: 30 });
    const bad = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Bad", triggerType: "client.birthday", steps: [{ type: "send_message", event: "package_expiring" }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ "steps.0.event": ["This reminder can only follow a package running out"] });
  });
});

describe("membership ending", () => {
  it("7 days before the last paid period ends; a renewed or cancelled membership isn't reminded", async () => {
    const s = await salonIn(h);
    const wfm = await preset(s, "membership_ending");
    await turnOn(s, wfm.id);
    const gold = await plan(s);
    const ending = await client(s);
    await member(s, ending, gold, ist("2027-05-14", "12:00"), ist("2027-06-14", "12:00"));
    const renewed = await client(s);
    await member(s, renewed, gold, ist("2027-05-14", "12:00"), ist("2027-06-14", "12:00"));
    await member(s, renewed, gold, ist("2027-06-14", "12:00"), ist("2027-07-14", "12:00"));
    const cancelled = await client(s);
    await member(s, cancelled, gold, ist("2027-05-14", "12:00"), ist("2027-06-14", "12:00"), "cancelled");
    const far = await client(s);
    await member(s, far, gold, ist("2027-06-01", "12:00"), ist("2027-07-01", "12:00"));

    await wf.daily(NOW);
    const m = await sent(s, "membership_ending", ending);
    expect(m).toHaveLength(1);
    expect(m[0]!.body).toMatch(/^Hi Maya, your Gold membership at .+ ends on .*14 June.*\. Renew at your next visit/);
    expect(m[0]!.body).toMatch(/\nUnsubscribe: /);
    for (const c of [renewed, cancelled, far]) expect(await sent(s, "membership_ending", c)).toEqual([]);
    await wf.daily(ist("2027-06-12", "11:00"));
    expect(await sent(s, "membership_ending", ending)).toHaveLength(1);

    const bad = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Bad", triggerType: "client.package_expiring", triggerConfig: { days: 7 }, steps: [{ type: "send_message", event: "membership_ending" }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ "steps.0.event": ["This reminder can only follow a membership ending"] });
  });
});
