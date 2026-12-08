// Phase 16 (Dev A): what a salon's billing state allows (read-only: reads yes, writes 402, billing and sign-out yes;
// suspended: only billing and sign-out), for every role; the plan limits where the action happens (403
// LIMIT_REACHED); and the super-admin's billing methods (BillingService.changePlanAsAdmin / extendTrial / setStatus).
import { randomUUID } from "node:crypto";
import { withTenant } from "@salon/db";
import { BillingService } from "../src/modules/billing/billing.service";
import { NotifyService } from "../src/modules/messaging/notify.service";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
let svc: BillingService;
beforeAll(async () => {
  h = await openHarness();
  svc = h.app.get(BillingService);
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
const salon = async () => {
  const r = await register(h, { timezone: "America/Toronto" });
  return { token: r.token as string, cookie: r.cookie as string, tenantId: r.body.tenant.id as string, userId: r.body.user.id as string };
};
const setStatus = async (tenantId: string, status: string) => {
  await q(`UPDATE tenants SET status = $2 WHERE id = $1`, [tenantId, status]);
  const keys = await h.redis.keys(`mc:${tenantId}:*`);
  if (keys.length) await h.redis.del(...keys);
};
const setPlan = (tenantId: string, code: string) => q(`UPDATE tenants SET plan_id = (SELECT id FROM plans WHERE code = $2) WHERE id = $1`, [tenantId, code]);
const actor = (userId: string) => ({ userId, ip: "203.0.113.9" });

describe("read-only and suspended salons, every role", () => {
  it("read-only: reads work, writes are 402 TENANT_READ_ONLY, billing works for the owner, everyone can sign out", async () => {
    const s = await salon();
    const members = [{ role: "owner", token: s.token, cookie: s.cookie }];
    for (const role of ["manager", "receptionist", "staff"]) members.push({ role, ...(await joinAs(h, s.token, role)) });
    await setStatus(s.tenantId, "read_only");
    for (const m of members) {
      expect([m.role, (await call(h, "GET", "/branches", { token: m.token })).status]).toEqual([m.role, 200]);
      const w = await call(h, "POST", "/clients", { token: m.token, body: { firstName: "Blocked" } });
      expect([m.role, w.status, w.body.error.code]).toEqual([m.role, 402, "TENANT_READ_ONLY"]);
      expect([m.role, (await call(h, "PATCH", "/me", { token: m.token, body: { name: "Still me" } })).status]).toEqual([m.role, 200]);
      // Billing: the owner's (billing.manage), whatever the state; the others get 403, not 402.
      const b = await call(h, "GET", "/billing/subscription", { token: m.token });
      expect([m.role, b.status]).toEqual([m.role, m.role === "owner" ? 200 : 403]);
    }
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "team" } });
    expect(co.status).toBe(200);
    for (const m of members) expect([m.role, (await call(h, "POST", "/auth/logout", { cookie: m.cookie })).status]).toEqual([m.role, 204]);
  });

  it("suspended: everything is 402 TENANT_SUSPENDED but billing (owner) and signing out", async () => {
    const s = await salon();
    const members = [{ role: "owner", token: s.token, cookie: s.cookie }];
    for (const role of ["manager", "receptionist", "staff"]) members.push({ role, ...(await joinAs(h, s.token, role)) });
    await setStatus(s.tenantId, "suspended");
    for (const m of members) {
      const r = await call(h, "GET", "/branches", { token: m.token });
      expect([m.role, r.status, r.body.error.code]).toEqual([m.role, 402, "TENANT_SUSPENDED"]);
      expect([m.role, (await call(h, "POST", "/clients", { token: m.token, body: { firstName: "X" } })).status]).toEqual([m.role, 402]);
      expect([m.role, (await call(h, "GET", "/me", { token: m.token })).status]).toEqual([m.role, 200]);
    }
    for (const url of ["/billing/subscription", "/billing/plans", "/billing/invoices"]) expect([url, (await call(h, "GET", url, { token: s.token })).status]).toEqual([url, 200]);
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "team" } });
    expect(co.status).toBe(200);
    // Paying lifts it.
    await h.app.inject({ method: "GET", url: `${new URL(co.body.url).pathname}/pay` });
    expect((await q(`SELECT status FROM tenants WHERE id = $1`, [s.tenantId]))[0].status).toBe("active");
    expect((await call(h, "GET", "/branches", { token: members[1]!.token })).status).toBe(200);
    for (const m of members) expect([m.role, (await call(h, "POST", "/auth/logout", { cookie: m.cookie })).status]).toEqual([m.role, 204]);
  });

  it("past due keeps full access", async () => {
    const s = await salon();
    await setStatus(s.tenantId, "past_due");
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Fine" } })).status).toBe(201);
  });
});

describe("plan limits", () => {
  it("staff: Solo has room for one active stylist; a second (or switching one back on) is 403 LIMIT_REACHED", async () => {
    const s = await salon();
    await setPlan(s.tenantId, "solo");
    const first = await call(h, "POST", "/staff", { token: s.token, body: { name: "Only" } });
    expect(first.status).toBe(201);
    const second = await call(h, "POST", "/staff", { token: s.token, body: { name: "Second" } });
    expect([second.status, second.body.error.code]).toEqual([403, "LIMIT_REACHED"]);
    expect(second.body.error.details).toEqual({ metric: "staff", used: 1, limit: 1 });
    expect(second.body.error.message).toContain("Your plan includes 1 active staff member");
    // An inactive one doesn't count, and can't be switched on while the plan is full.
    const off = await call(h, "POST", "/staff", { token: s.token, body: { name: "Off", isActive: false } });
    expect(off.status).toBe(201);
    expect((await call(h, "PATCH", `/staff/${off.body.id}`, { token: s.token, body: { isActive: true } })).body.error.code).toBe("LIMIT_REACHED");
    expect((await call(h, "PATCH", `/staff/${first.body.id}`, { token: s.token, body: { isActive: false } })).status).toBe(200);
    expect((await call(h, "PATCH", `/staff/${off.body.id}`, { token: s.token, body: { isActive: true } })).status).toBe(200);
  });

  it("staff: Team bills extras instead of refusing; two at once never both take Solo's last place", async () => {
    const t = await salon();
    await setPlan(t.tenantId, "team");
    for (const name of ["A", "B", "C", "D", "E"]) expect((await call(h, "POST", "/staff", { token: t.token, body: { name } })).status).toBe(201);
    const s = await salon();
    await setPlan(s.tenantId, "solo");
    const both = await Promise.all(["X", "Y"].map((name) => call(h, "POST", "/staff", { token: s.token, body: { name } })));
    expect(both.map((r) => r.status).sort()).toEqual([201, 403]);
  });

  it("branches: one open branch on Solo and Team, unlimited on Pro/AI (the trial)", async () => {
    const s = await salon();
    const body = { name: "Second", timezone: "America/Toronto" };
    await setPlan(s.tenantId, "team");
    const r = await call(h, "POST", "/branches", { token: s.token, body });
    expect([r.status, r.body.error.code, r.body.error.details]).toEqual([403, "LIMIT_REACHED", { metric: "branches", used: 1, limit: 1 }]);
    const closed = await call(h, "POST", "/branches", { token: s.token, body: { ...body, name: "Closed", isActive: false } });
    expect(closed.status).toBe(201);
    expect((await call(h, "PATCH", `/branches/${closed.body.id}`, { token: s.token, body: { isActive: true } })).body.error.code).toBe("LIMIT_REACHED");
    await q(`UPDATE tenants SET plan_id = NULL WHERE id = $1`, [s.tenantId]);
    expect((await call(h, "POST", "/branches", { token: s.token, body })).status).toBe(201);
  });

  it("AI call minutes: none on a plan without the AI receptionist; used up this month on Pro/AI", async () => {
    const s = await salon();
    const clientId = (await q(`INSERT INTO clients (tenant_id, first_name, phone_e164) VALUES ($1, 'Pat', '+14165550123') RETURNING id`, [s.tenantId]))[0].id as string;
    await setPlan(s.tenantId, "solo");
    const r = await call(h, "POST", `/clients/${clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
    expect([r.status, r.body.error.code, r.body.error.details]).toEqual([403, "LIMIT_REACHED", { metric: "aiMinutes", used: 0, limit: 0 }]);
    await setPlan(s.tenantId, "pro_ai");
    // 500 minutes on one branch, all spent this month by the AI.
    await q(`INSERT INTO calls (tenant_id, direction, from_e164, to_e164, provider, status, answered_by, duration_s, started_at) VALUES ($1, 'inbound', '+14165550199', '+14165550100', 'twilio', 'completed', 'ai', 30000, now())`, [s.tenantId]);
    const used = await call(h, "POST", `/clients/${clientId}/outbound-calls`, { token: s.token, body: { reason: "FEEDBACK" } });
    expect(used.body.error).toMatchObject({ code: "LIMIT_REACHED", details: { metric: "aiMinutes", used: 500, limit: 500 } });
    const meter = (await call(h, "GET", "/billing/subscription", { token: s.token })).body.usage.find((u: { metric: string }) => u.metric === "aiMinutes");
    expect(meter).toMatchObject({ used: 500, included: 500, hardLimit: 500 });
  });

  it("texts: a message over the month's allowance isn't sent, and says why", async () => {
    const s = await salon();
    const code = `t_sms_${s.tenantId.slice(0, 8)}`;
    await q(`INSERT INTO plans (code, name, price_monthly, price_yearly, currency, limits, is_public) VALUES ($1, 'SMS test', 1, 10, 'XTS', '{"sms":1}', false)`, [code]);
    await setPlan(s.tenantId, code);
    const notify = h.app.get(NotifyService);
    const add = () => withTenant(h.prisma, s.tenantId, (tx) => notify.add(tx, s.tenantId, { event: "test", channel: "sms", recipient: "+14165550142", dedupeKey: `t:${randomUUID()}`, body: "Hi" }));
    const a = await add();
    expect((await notify.attempt(s.tenantId, a!))?.status).toBe("sent");
    const b = await add();
    const o = await notify.attempt(s.tenantId, b!);
    expect(o).toMatchObject({ status: "failed" });
    expect(o!.error).toContain("text messages on the salon's plan are used up");
  });
});

describe("the super-admin's billing methods", () => {
  it("extendTrial: reopens an ended trial, re-arms the reminders; refused with a paid subscription", async () => {
    const s = await salon();
    await q(`UPDATE tenants SET trial_ends_at = now() - interval '2 days' WHERE id = $1`, [s.tenantId]);
    await setStatus(s.tenantId, "read_only");
    await q(`INSERT INTO tenant_billing (tenant_id, restricted_since, restricted_reason) VALUES ($1, now(), 'trial_ended')`, [s.tenantId]);
    await q(`INSERT INTO billing_notices (tenant_id, kind, key) VALUES ($1, 'trial_ended', 'x'), ($1, 'trial_ending', 'y')`, [s.tenantId]);
    const out = await svc.extendTrial(s.tenantId, { days: 7 }, actor(s.userId));
    expect(out).toMatchObject({ status: "trial", trialDaysLeft: 7, dunning: { restrictedReason: null } });
    expect(await q(`SELECT kind FROM billing_notices WHERE tenant_id = $1`, [s.tenantId])).toEqual([]);
    expect((await q(`SELECT diff, ip FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.billing.trial_extended'`, [s.tenantId]))[0]).toMatchObject({ ip: "203.0.113.9", diff: { days: 7, status: { from: "read_only", to: "trial" } } });
    // The member can write again at once (the membership cache was dropped).
    expect((await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Back" } })).status).toBe(201);
    // From the current end when it hasn't ended.
    expect((await svc.extendTrial(s.tenantId, { days: 3 }, actor(s.userId))).trialDaysLeft).toBe(10);

    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "solo" } });
    await h.app.inject({ method: "GET", url: `${new URL(co.body.url).pathname}/pay` });
    await expect(svc.extendTrial(s.tenantId, { days: 3 }, actor(s.userId))).rejects.toMatchObject({ response: { code: "HAS_SUBSCRIPTION" } });
  });

  it("setStatus: suspends (writes blocked, not lifted by billing) and lifts back to what billing says", async () => {
    const s = await salon();
    const sus = await svc.setStatus(s.tenantId, { status: "suspended", reason: "chargeback" }, actor(s.userId));
    expect(sus).toMatchObject({ status: "suspended", dunning: { adminSuspended: true } });
    expect((await call(h, "GET", "/branches", { token: s.token })).body.error.code).toBe("TENANT_SUSPENDED");
    // An admin suspension isn't lifted by extending the trial either.
    expect((await svc.extendTrial(s.tenantId, { days: 2 }, actor(s.userId))).status).toBe("suspended");
    const back = await svc.setStatus(s.tenantId, { status: "active" }, actor(s.userId));
    expect(back).toMatchObject({ status: "trial", dunning: { adminSuspended: false } });
    expect((await call(h, "GET", "/branches", { token: s.token })).status).toBe(200);
    // Trial over and nothing paid: read-only.
    await q(`UPDATE tenants SET trial_ends_at = now() - interval '1 day' WHERE id = $1`, [s.tenantId]);
    await svc.setStatus(s.tenantId, { status: "suspended" }, actor(s.userId));
    expect((await svc.setStatus(s.tenantId, { status: "active" }, actor(s.userId))).status).toBe("read_only");
    const audit = await q(`SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.billing.status_changed' ORDER BY created_at`, [s.tenantId]);
    expect(audit[0].diff).toEqual({ status: { from: "trial", to: "suspended" }, reason: "chargeback" });
  });

  it("changePlanAsAdmin: without a subscription the plan is set at once; with one it's the owner's change", async () => {
    const s = await salon();
    expect((await svc.changePlanAsAdmin(s.tenantId, { planCode: "team" }, actor(s.userId))).plan?.code).toBe("team");
    expect((await q(`SELECT status FROM tenants WHERE id = $1`, [s.tenantId]))[0].status).toBe("trial");
    await expect(svc.changePlanAsAdmin(s.tenantId, { planCode: "nope" }, actor(s.userId))).rejects.toMatchObject({ response: { code: "PLAN_NOT_FOUND" } });
    const co = await call(h, "POST", "/billing/checkout", { token: s.token, body: { planCode: "team" } });
    await h.app.inject({ method: "GET", url: `${new URL(co.body.url).pathname}/pay` });
    const up = await svc.changePlanAsAdmin(s.tenantId, { planCode: "pro_ai" }, actor(s.userId));
    expect(up).toMatchObject({ plan: { code: "pro_ai" }, subscription: { status: "active" } });
    expect(await q(`SELECT action FROM audit_logs WHERE tenant_id = $1 AND action = 'admin.billing.plan_changed'`, [s.tenantId])).toHaveLength(2);
  });
});
