// Phase 10 workflows (PLAN.md §2I "Workflow builder", §9 workflow.tick and birthday/reactivation daily, acceptance #9;
// review log #45): ready-made thank-you, birthday and 60-day we-miss-you workflows, switched off until the salon turns
// them on; a finished visit, a birthday (from 09:00 local) or a lapse starts a run once; conditions, waits, tags and
// tasks; marketing only with consent and with the unsubscribe footer.
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, type Harness, joinAs, openHarness, uniqueEmail } from "./support";
import { WorkflowsService } from "../src/modules/messaging/workflows.service";

let h: Harness;
let wf: WorkflowsService;
beforeAll(async () => {
  h = await openHarness();
  wf = h.app.get(WorkflowsService);
});
afterAll(() => h.close());

const TUESDAY = nextWeekday(2);
const q = async (sql: string, params: unknown[] = []) => (await h.owner.query(sql, params)).rows;
let n = 0;
const phone = () => `+9197${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;
/** An instant at a local time in India (the test salons' zone). */
const ist = (day: string, hhmm: string) => Date.parse(`${day}T${hhmm}:00+05:30`);

type Flow = { id: string; name: string; presetKey: string | null; isActive: boolean; triggerType: string; triggerConfig: { days?: number }; steps: unknown[] };
async function flows(s: Salon): Promise<Flow[]> {
  const r = await call(h, "GET", "/workflows", { token: s.token });
  if (r.status !== 200) throw new Error(`workflows: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.data;
}
const preset = async (s: Salon, key: string) => (await flows(s)).find((f) => f.presetKey === key)!;
const turnOn = async (s: Salon, id: string) => expect((await call(h, "PATCH", `/workflows/${id}/active`, { token: s.token, body: { isActive: true } })).status).toBe(200);
async function client(s: Salon, body: Record<string, unknown>) {
  const r = await call(h, "POST", "/clients", { token: s.token, body: { firstName: "Maya", lastName: "Patel", ...body } });
  if (r.status !== 201) throw new Error(`client: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
async function visit(s: Salon, clientId: string, time = "10:00") {
  const r = await call(h, "POST", "/appointments", { token: s.token, body: { serviceIds: [s.svc.cut], staffId: s.staff[0], startsAt: at(TUESDAY, time), clientId } });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  return r.body.id as string;
}
const complete = (s: Salon, id: string) => call(h, "POST", `/appointments/${id}/complete`, { token: s.token, body: {} });
/** Waits until no one holds the run (a tick advancing it commits first), then checks it isn't left waiting. */
async function settled(runId: string) {
  await q("SELECT id FROM workflow_runs WHERE id = $1 FOR UPDATE", [runId]);
  expect((await q("SELECT status::text FROM workflow_runs WHERE id = $1", [runId]))[0].status).toBe("completed");
}
const runsOf = (s: Salon, id: string) => call(h, "GET", `/workflows/${id}/runs`, { token: s.token }).then((r) => r.body.data as { status: string; client: { name: string } | null; log: { outcome: string; detail?: string }[]; nextRunAt: string | null }[]);
const sent = (s: Salon, event: string, clientId: string) =>
  q("SELECT channel, recipient, subject, body FROM notification_log WHERE tenant_id = $1 AND event = $2 AND client_id = $3 ORDER BY channel", [s.tenantId, event, clientId]) as Promise<{ channel: string; recipient: string; subject: string | null; body: string }[]>;

describe("workflows", () => {
  it("every salon gets the six ready-made workflows, switched off, once; a deleted one stays deleted; owners and managers only", async () => {
    const s = await salonIn(h);
    const list = await flows(s);
    expect(list.map((f) => [f.presetKey, f.name, f.isActive, f.triggerType])).toEqual([
      ["thank_you", "Thank you after a visit", false, "appointment.completed"],
      ["birthday", "Birthday wishes", false, "client.birthday"],
      ["reactivation", "We miss you (60 days)", false, "client.no_visit"],
      ["rebook", "Time to rebook", false, "client.rebook_due"],
      ["package_expiring", "Package running out", false, "client.package_expiring"],
      ["membership_ending", "Membership ending", false, "client.membership_ending"],
    ]);
    expect(list[2]!.triggerConfig).toEqual({ days: 60 });
    expect(list[4]!.triggerConfig).toEqual({ days: 7 });
    expect(await flows(s)).toHaveLength(6);
    expect((await call(h, "DELETE", `/workflows/${list[1]!.id}`, { token: s.token })).status).toBe(200);
    expect((await flows(s)).map((f) => f.presetKey)).toEqual(["thank_you", "reactivation", "rebook", "package_expiring", "membership_ending"]);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/workflows", { token: desk.token })).status).toBe(403);
    const other = await salonIn(h);
    expect((await call(h, "PATCH", `/workflows/${list[0]!.id}/active`, { token: other.token, body: { isActive: true } })).status).toBe(404);
  });

  it("refuses what can't run: a thank-you with no visit, a lapse with no days, a wait at the end, another salon's tag", async () => {
    const s = await salonIn(h);
    const base = { name: "X", triggerType: "client.birthday", conditions: [], steps: [{ type: "send_message", event: "birthday" }] };
    const bad = async (body: Record<string, unknown>, field: string) => {
      const r = await call(h, "POST", "/workflows", { token: s.token, body: { ...base, ...body } });
      expect([field, r.status]).toEqual([field, 400]);
      expect(Object.keys(r.body.error?.fields ?? r.body.fields ?? {})).toContain(field);
    };
    await bad({ steps: [{ type: "send_message", event: "thank_you" }] }, "steps.0.event");
    await bad({ triggerType: "client.no_visit" }, "triggerConfig.days");
    await bad({ triggerType: "client.no_visit", triggerConfig: { days: 3 } }, "triggerConfig.days");
    await bad({ steps: [{ type: "send_message", event: "birthday" }, { type: "wait", hours: 2 }] }, "steps.1");
    await bad({ steps: [] }, "steps");
    await bad({ name: " " }, "name");
    const other = await salonIn(h);
    const tag = await call(h, "POST", "/tags", { token: other.token, body: { name: "VIP" } });
    await bad({ conditions: [{ type: "has_tag", tagId: tag.body.id }] }, "conditions.0.tagId");
    // And a good one, saved and changed.
    const ok = await call(h, "POST", "/workflows", { token: s.token, body: { ...base, name: "Birthday text" } });
    expect(ok.status).toBe(201);
    expect(ok.body).toEqual(expect.objectContaining({ name: "Birthday text", isActive: false, presetKey: null, runs: 0 }));
    const put = await call(h, "PUT", `/workflows/${ok.body.id}`, { token: s.token, body: { ...base, name: "Lapsed", triggerType: "client.no_visit", triggerConfig: { days: 90 }, steps: [{ type: "send_message", event: "reactivation" }] } });
    expect(put.body).toEqual(expect.objectContaining({ name: "Lapsed", triggerConfig: { days: 90 } }));
    expect((await q("SELECT action FROM audit_logs WHERE entity_id = $1 ORDER BY created_at", [ok.body.id])).map((r) => r.action)).toEqual(["workflow.create", "workflow.update"]);
  });

  it("a finished visit thanks the client once, by email and text; a condition not met sends nothing", async () => {
    const s = await salonIn(h);
    const thanks = await preset(s, "thank_you");
    const email = uniqueEmail("maya");
    const mobile = phone();
    const c = await client(s, { email, phone: mobile });
    const id = await visit(s, c);
    // Off: nothing.
    expect((await complete(s, id)).status).toBe(200);
    expect(await sent(s, "thank_you", c)).toEqual([]);

    await turnOn(s, thanks.id);
    const id2 = await visit(s, c, "12:00");
    expect((await complete(s, id2)).status).toBe(200);
    const msgs = await sent(s, "thank_you", c);
    expect(msgs.map((m) => [m.channel, m.recipient])).toEqual([["email", email], ["sms", mobile]]);
    expect(msgs[0]!.subject).toMatch(/^Thanks for visiting /);
    // A service message: no unsubscribe footer.
    expect(msgs[1]!.body).not.toMatch(/Unsubscribe/);
    const runs = await runsOf(s, thanks.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toEqual(expect.objectContaining({ status: "completed", client: expect.objectContaining({ name: "Maya Patel" }) }));
    expect(runs[0]!.log.map((l) => l.outcome)).toEqual(["sent", "done"]);
    // Started again for the same visit: nothing new.
    expect(await wf.visitCompleted(s.tenantId, id2)).toBe(0);

    // Only clients with 5 visits: this one has fewer, so the run ends at the start.
    const r = await call(h, "PUT", `/workflows/${thanks.id}`, { token: s.token, body: { name: thanks.name, triggerType: "appointment.completed", conditions: [{ type: "min_visits", count: 5 }], steps: thanks.steps, isActive: true } });
    expect(r.status).toBe(200);
    const id3 = await visit(s, c, "14:00");
    await complete(s, id3);
    expect(await sent(s, "thank_you", c)).toHaveLength(2);
    expect((await runsOf(s, thanks.id))[0]!.log).toEqual([expect.objectContaining({ outcome: "conditions", detail: "min_visits:5" })]);
  });

  it("WhatsApp and AI call steps: WhatsApp needs the client's opt-in and an approved template (sending: whatsapp-workflows.spec), the call queued for the voice agent", async () => {
    const s = await salonIn(h);
    // A feedback call or a thank-you needs a finished visit.
    const bad = await call(h, "POST", "/workflows", {
      token: s.token,
      body: { name: "Bad", triggerType: "client.birthday", steps: [{ type: "ai_call", reason: "feedback" }, { type: "send_whatsapp", event: "thank_you" }] },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ "steps.0.reason": ["A feedback call can only follow a finished visit"], "steps.1.event": ["A thank-you can only follow a finished visit"] });
    expect((await call(h, "POST", "/workflows", { token: s.token, body: { name: "Bad", triggerType: "appointment.completed", steps: [{ type: "ai_call", reason: "sell_more" }] } })).status).toBe(400);

    const made = await call(h, "POST", "/workflows", {
      token: s.token,
      body: {
        name: "After the visit",
        triggerType: "appointment.completed",
        steps: [{ type: "send_whatsapp", event: "thank_you" }, { type: "send_whatsapp", event: "reactivation" }, { type: "ai_call", reason: "feedback" }],
        isActive: true,
      },
    });
    expect(made.status).toBe(201);
    const flowId = made.body.id as string;

    // With a mobile but no WhatsApp opt-in (Meta requires it): neither goes.
    const withPhone = await client(s, { phone: phone() });
    const v1 = await visit(s, withPhone);
    expect((await complete(s, v1)).status).toBe(200);
    let runs = await runsOf(s, flowId);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "no_whatsapp"], ["skipped", "no_whatsapp"], ["call_queued", "feedback"], ["done", undefined]]);
    // Nothing of the workflow's goes out by another channel instead (the booking's own confirmation is not the workflow's).
    expect(await q("SELECT channel FROM notification_log WHERE tenant_id = $1 AND client_id = $2 AND event IN ('thank_you', 'reactivation')", [s.tenantId, withPhone])).toEqual([]);
    const calls = await q("SELECT client_id, reason::text, status::text, ref_type, workflow_run_id IS NOT NULL AS from_run FROM outbound_calls WHERE tenant_id = $1", [s.tenantId]);
    expect(calls).toEqual([{ client_id: withPhone, reason: "FEEDBACK", status: "pending", ref_type: "workflow_run", from_run: true }]);

    // Agreed to WhatsApp, but the salon has no approved template: not sent, and the log says so.
    const agreed = await client(s, { phone: phone(), optInWhatsapp: true, optInMarketing: true }); // QA B: WhatsApp marketing needs marketing consent too
    const v2 = await visit(s, agreed, "12:00");
    await complete(s, v2);
    runs = await runsOf(s, flowId);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "no_template"], ["skipped", "no_template"], ["call_queued", "feedback"], ["done", undefined]]);

    // No mobile: nothing to message or call.
    const noPhone = await client(s, { email: uniqueEmail("nophone") });
    const v3 = await visit(s, noPhone, "14:00");
    await complete(s, v3);
    runs = await runsOf(s, flowId);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "no_contact"], ["skipped", "no_contact"], ["skipped", "no_contact"], ["done", undefined]]);
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 2 }]);
  });

  it("waits, then tags the client and makes a task for the desk", async () => {
    const s = await salonIn(h);
    const tag = (await call(h, "POST", "/tags", { token: s.token, body: { name: "Follow up" } })).body.id as string;
    const w = await call(h, "POST", "/workflows", {
      token: s.token,
      body: { name: "Check in after colour", triggerType: "appointment.completed", isActive: true, steps: [{ type: "wait", hours: 48 }, { type: "add_tag", tagId: tag }, { type: "create_task", title: "Call to ask about the colour", dueInHours: 24 }] },
    });
    expect(w.status).toBe(201);
    const c = await client(s, {});
    const id = await visit(s, c);
    await complete(s, id);
    let runs = await runsOf(s, w.body.id);
    expect(runs[0]!.status).toBe("queued");
    const due = Date.parse(runs[0]!.nextRunAt!);
    expect(due - Date.now()).toBeGreaterThan(47 * 3_600_000);

    await wf.tick(due - 60_000);
    expect((await runsOf(s, w.body.id))[0]!.status).toBe("queued");
    await wf.tick(due + 1000);
    runs = await runsOf(s, w.body.id);
    expect(runs[0]!.status).toBe("completed");
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail ?? null])).toEqual([["waiting", "48"], ["tagged", "Follow up"], ["task", "Call to ask about the colour"], ["done", null]]);
    expect(await q("SELECT 1 FROM client_tags WHERE client_id = $1 AND tag_id = $2", [c, tag])).toHaveLength(1);
    const [task] = await q("SELECT title, client_id, appointment_id, due_at FROM tasks WHERE tenant_id = $1", [s.tenantId]);
    expect(task).toEqual(expect.objectContaining({ title: "Call to ask about the colour", client_id: c, appointment_id: id }));
    expect((task.due_at as Date).getTime()).toBe(due + 1000 + 24 * 3_600_000);

    // Switched off while a run waits: it stays parked.
    const id2 = await visit(s, c, "12:00");
    await complete(s, id2);
    await call(h, "PATCH", `/workflows/${w.body.id}/active`, { token: s.token, body: { isActive: false } });
    await wf.tick(Date.now() + 49 * 3_600_000);
    expect((await runsOf(s, w.body.id))[0]!.status).toBe("queued");
  });

  it("birthdays from 09:00 local, once a year, only by the channels the client agreed to, with the unsubscribe footer", async () => {
    const s = await salonIn(h);
    const bday = await preset(s, "birthday");
    await turnOn(s, bday.id);
    const email = uniqueEmail("bday");
    const today = "2027-03-15";
    const yes = await client(s, { email, phone: phone(), birthday: "1990-03-15", optInEmail: true });
    const no = await client(s, { email: uniqueEmail("x"), birthday: "1991-03-15" });
    const other = await client(s, { email: uniqueEmail("y"), birthday: "1990-03-16", optInMarketing: true });

    await wf.daily(ist(today, "08:59"));
    expect(await sent(s, "birthday", yes)).toEqual([]);
    await wf.daily(ist(today, "09:00"));
    const m = await sent(s, "birthday", yes);
    // Email agreed to; no text consent (no opt-in, no visit in two years).
    expect(m.map((x) => x.channel)).toEqual(["email"]);
    expect(m[0]!.subject).toMatch(/^Happy Birthday from /);
    expect(m[0]!.body).toMatch(/\n\nSent by .+\nUnsubscribe: http:\/\/localhost:5174\/unsubscribe\/[0-9a-f]{64}\./);
    expect(await sent(s, "birthday", no)).toEqual([]);
    expect(await sent(s, "birthday", other)).toEqual([]);
    const runs = await runsOf(s, bday.id);
    expect(runs.find((r) => r.client?.name === "Maya Patel" && r.log[0]?.outcome === "skipped")?.log[0]?.detail).toBe("no_consent");

    // Later the same day, and the next year.
    await wf.daily(ist(today, "15:00"));
    expect(await sent(s, "birthday", yes)).toHaveLength(1);
    await wf.daily(ist("2028-03-15", "09:30"));
    expect(await sent(s, "birthday", yes)).toHaveLength(2);

    // 29 February, in a year without one: the 28th.
    const leap = await client(s, { email: uniqueEmail("leap"), birthday: "2000-02-29", optInMarketing: true });
    await wf.daily(ist("2027-02-28", "10:00"));
    expect(await sent(s, "birthday", leap)).toHaveLength(1);
  });

  it("we miss you: 60 days after the last visit (within a week), not with a booking ahead, by implied consent", async () => {
    const s = await salonIn(h);
    const re = await preset(s, "reactivation");
    await turnOn(s, re.id);
    const today = "2027-06-10";
    const now = ist(today, "11:00");
    const lapsed = await client(s, { phone: phone() });
    const recent = await client(s, { phone: phone() });
    const booked = await client(s, { phone: phone() });
    const long = await client(s, { phone: phone() });
    await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [lapsed, new Date(ist("2027-04-09", "18:00"))]); // 62 days
    await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [recent, new Date(ist("2027-04-12", "18:00"))]); // 59 days
    await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [booked, new Date(ist("2027-04-10", "18:00"))]);
    await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [long, new Date(ist("2027-04-01", "18:00"))]); // 70 days: past the week
    const ahead = await visit(s, booked);
    await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [ahead, new Date(now + 86_400_000), new Date(now + 86_400_000 + 1_800_000)]);

    await wf.daily(now);
    const m = await sent(s, "reactivation", lapsed);
    expect(m.map((x) => x.channel)).toEqual(["sms"]);
    expect(m[0]!.body).toMatch(/^Hi Maya, it's been a while since your last visit/);
    expect(m[0]!.body).toMatch(/\nUnsubscribe: /);
    for (const c of [recent, booked, long]) expect(await sent(s, "reactivation", c)).toEqual([]);
    // The next days: still once for this lapse.
    await wf.daily(ist("2027-06-12", "11:00"));
    expect(await sent(s, "reactivation", lapsed)).toHaveLength(1);
    // Two days on, the client seen 59 days before reaches 60 (61 now): their turn.
    expect(await sent(s, "reactivation", recent)).toHaveLength(1);
    // Messages switched off for the salon: nothing starts.
    const late = await client(s, { phone: phone() });
    await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [late, new Date(ist("2027-04-14", "18:00"))]); // 60 days on 13 June
    await q("UPDATE tenants SET enabled_modules = array_remove(enabled_modules, 'notifications') WHERE id = $1", [s.tenantId]);
    await wf.daily(ist("2027-06-13", "11:00"));
    expect(await sent(s, "reactivation", late)).toEqual([]);
  });
});

// Phase 11 (review log #66): "Time for your next cut?" when a service's rebooking interval has passed.
describe("the rebooking reminder", () => {
  it("the service's interval after a finished visit (within a week), not if had again or booked ahead; once per visit", async () => {
    const s = await salonIn(h);
    await q("UPDATE services SET rebook_interval_days = 28 WHERE id = $1", [s.svc.cut]);
    const rb = await preset(s, "rebook");
    await turnOn(s, rb.id);
    const today = "2027-06-10";
    const now = ist(today, "11:00");
    /** A finished Cut for this client on `day` at 18:00 IST. */
    let slot = 0;
    const had = async (clientId: string, day: string) => {
      // Booked on a free half-hour of the test Tuesday, finished, then moved back to `day`.
      const id = await visit(s, clientId, `${String(10 + Math.floor(slot / 2)).padStart(2, "0")}:${slot++ % 2 ? "30" : "00"}`);
      expect((await complete(s, id)).status).toBe(200);
      const at = ist(day, "18:00");
      await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [id, new Date(at), new Date(at + 1_800_000)]);
      await q("UPDATE clients SET last_visit_at = $2 WHERE id = $1", [clientId, new Date(at)]);
      return id;
    };
    const due = await client(s, { phone: phone() });
    await had(due, "2027-05-13"); // 28 days
    const early = await client(s, { phone: phone() });
    await had(early, "2027-05-20"); // 21 days
    const grace = await client(s, { phone: phone() });
    await had(grace, "2027-05-08"); // 33 days: within the week after
    const long = await client(s, { phone: phone() });
    await had(long, "2027-05-01"); // 40 days: past the week
    const again = await client(s, { phone: phone() });
    await had(again, "2027-05-13");
    await had(again, "2027-06-01"); // had a cut since
    const booked = await client(s, { phone: phone() });
    await had(booked, "2027-05-13");
    const ahead = await visit(s, booked, "16:00");
    await q("UPDATE appointments SET starts_at = $2, ends_at = $3 WHERE id = $1", [ahead, new Date(now + 86_400_000), new Date(now + 86_400_000 + 1_800_000)]);

    // Before 09:00 local: nothing yet.
    await wf.daily(ist(today, "08:30"));
    expect(await sent(s, "rebook_due", due)).toEqual([]);
    await wf.daily(now);
    const m = await sent(s, "rebook_due", due);
    expect(m.map((x) => x.channel)).toEqual(["sms"]);
    expect(m[0]!.body).toMatch(/^Hi Maya, it's been 28 days since your Cut with Asha\. Ready for the next one\?/);
    expect(m[0]!.body).toMatch(/\nUnsubscribe: /);
    expect(await sent(s, "rebook_due", grace)).toHaveLength(1);
    for (const c of [early, long, again, booked]) expect(await sent(s, "rebook_due", c)).toEqual([]);
    // The next day: still once for that visit.
    await wf.daily(ist("2027-06-11", "11:00"));
    expect(await sent(s, "rebook_due", due)).toHaveLength(1);
    // A service without an interval reminds nobody.
    await q("UPDATE services SET rebook_interval_days = NULL WHERE id = $1", [s.svc.cut]);
    const none = await client(s, { phone: phone() });
    await had(none, "2027-05-15");
    await wf.daily(ist("2027-06-12", "11:00"));
    expect(await sent(s, "rebook_due", none)).toEqual([]);
  });

  it("the reminder names the service, so only this trigger can send it", async () => {
    const s = await salonIn(h);
    const bad = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Bad", triggerType: "client.birthday", steps: [{ type: "send_message", event: "rebook_due" }] } });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ "steps.0.event": ["A rebooking reminder can only follow a service being due again"] });
  });
});

describe("AI call steps for every outbound reason (Phase 13)", () => {
  it("queues the call for voice.dial with the workflow as its source, once per run and step", async () => {
    const s = await salonIn(h);
    const made = await call(h, "POST", "/workflows", {
      token: s.token,
      body: { name: "Calls after the visit", triggerType: "appointment.completed", isActive: true, steps: [{ type: "ai_call", reason: "payment_due" }, { type: "ai_call", reason: "manual" }, { type: "ai_call", reason: "lead_follow_up" }] },
    });
    expect(made.status).toBe(201);
    const c = await client(s, { phone: phone() });
    await complete(s, await visit(s, c));
    const runs = await runsOf(s, made.body.id);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["call_queued", "payment_due"], ["call_queued", "manual"], ["call_queued", "lead_follow_up"], ["done", undefined]]);
    const rows = await q("SELECT reason::text, source, ref_type, dedupe_key, status::text FROM outbound_calls WHERE tenant_id = $1 ORDER BY dedupe_key", [s.tenantId]);
    expect(rows.map((r) => [r.reason, r.source, r.ref_type, r.status])).toEqual([
      ["PAYMENT_DUE", "workflow", "workflow_run", "pending"],
      ["MANUAL", "workflow", "workflow_run", "pending"],
      ["LEAD_FOLLOW_UP", "workflow", "workflow_run", "pending"],
    ]);
    expect(rows.map((r) => r.dedupe_key)).toEqual([0, 1, 2].map((i) => expect.stringMatching(new RegExp(`^wf:[0-9a-f-]{36}:${i}:call$`))));
  });

  it("refuses a reason its trigger can't name, and the ones the system calls by itself", async () => {
    const s = await salonIn(h);
    const bad = await call(h, "POST", "/workflows", {
      token: s.token,
      body: {
        name: "Bad",
        triggerType: "client.birthday",
        steps: [
          { type: "ai_call", reason: "birthday" },
          { type: "ai_call", reason: "rebook_due" },
          { type: "ai_call", reason: "reminder" },
          { type: "ai_call", reason: "waitlist_offer" },
          { type: "ai_call", reason: "missed_call_callback" },
          { type: "ai_call", reason: "staff_absence_reschedule" },
          { type: "ai_call", reason: "campaign" },
        ],
      },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({
      "steps.1.reason": ["A rebooking call can only follow a service being due again"],
      "steps.2.reason": ["Reminder calls go out by themselves when a WhatsApp reminder isn't answered"],
      "steps.3.reason": ["Waitlist offers go from the waitlist, one client at a time"],
      "steps.4.reason": ["Missed calls are called back by themselves"],
      "steps.5.reason": ["Clients of an absent stylist are called by themselves"],
    });
  });
});

describe("Phase 13 review: steps checked when they run", () => {
  it("an AI call step whose reason its trigger doesn't allow is skipped when it runs, with the rule's words (item 12)", async () => {
    const s = await salonIn(h);
    // Saved before the rule (or around it): straight into the table.
    const [w] = await q(
      `INSERT INTO workflows (tenant_id, name, trigger_type, steps, is_active) VALUES ($1, 'Old', 'appointment.completed', $2::jsonb, true) RETURNING id`,
      [s.tenantId, JSON.stringify([{ type: "ai_call", reason: "birthday" }, { type: "ai_call", reason: "feedback" }])],
    );
    const c = await client(s, { phone: phone() });
    await complete(s, await visit(s, c));
    const runs = await runsOf(s, w.id);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["skipped", "A birthday call can only follow a birthday"], ["call_queued", "feedback"], ["done", undefined]]);
    expect(await q("SELECT reason::text FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ reason: "FEEDBACK" }]);
  });

  it("a task step run by the scheduler's tick and by hand at the same moment makes one task (Phase 15 flake)", async () => {
    const s = await salonIn(h);
    const w = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Task", triggerType: "appointment.completed", isActive: true, steps: [{ type: "create_task", title: "Ring about the colour", dueInHours: null }] } });
    const c = await client(s, { phone: phone() });
    await complete(s, await visit(s, c));
    const [run] = await q("SELECT id FROM workflow_runs WHERE workflow_id = $1", [w.body.id]);
    for (let k = 0; k < 5; k++) {
      await q("UPDATE workflow_runs SET status = 'queued', current_step = 0, next_run_at = now() - interval '1 minute' WHERE id = $1", [run.id]);
      await Promise.all([wf.tick(), wf.advance(s.tenantId, run.id), wf.advance(s.tenantId, run.id)]);
      await settled(run.id);
    }
    expect(await q("SELECT dedupe_key FROM tasks WHERE tenant_id = $1", [s.tenantId])).toEqual([{ dedupe_key: `wf:${run.id}:0:task` }]);
    const log = (await runsOf(s, w.body.id))[0]!.log.map((l) => [l.outcome, l.detail]);
    // The first run made it; each of the 5 runs again (exactly one advancer each) found it there.
    expect(log).toEqual([["task", "Ring about the colour"], ["done", undefined], ...Array.from({ length: 5 }, () => [["skipped", "task_exists"], ["done", undefined]]).flat()]);
  });

  it("a task step run again makes no second task (item 17: wf:<run>:<step>:task)", async () => {
    const s = await salonIn(h);
    const w = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Task", triggerType: "appointment.completed", isActive: true, steps: [{ type: "create_task", title: "Ring about the colour", dueInHours: null }] } });
    expect(w.status).toBe(201);
    const c = await client(s, { phone: phone() });
    await complete(s, await visit(s, c));
    const [run] = await q("SELECT id FROM workflow_runs WHERE workflow_id = $1", [w.body.id]);
    // The run is run again from its task step (as after a crash between the task and the run's own save). Due a minute
    // ago: next_run_at is kept to the millisecond (rounded), so SQL now() can land 1 ms after the JS clock advance() reads
    // and the run would not be due yet (Phase 15 flake fix).
    await q("UPDATE workflow_runs SET status = 'queued', current_step = 0, next_run_at = now() - interval '1 minute' WHERE id = $1", [run.id]);
    await wf.advance(s.tenantId, run.id);
    // The scheduler's tick (every minute, any test process on the same queue) may have taken the run first: advance()
    // then skips the locked row and returns. Wait for whoever has it to commit, then check it ran to the end.
    await settled(run.id);
    const tasks = await q("SELECT title, dedupe_key FROM tasks WHERE tenant_id = $1", [s.tenantId]);
    expect(tasks).toEqual([{ title: "Ring about the colour", dedupe_key: `wf:${run.id}:0:task` }]);
    const runs = await runsOf(s, w.body.id);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["task", "Ring about the colour"], ["done", undefined], ["skipped", "task_exists"], ["done", undefined]]);
  });
});

describe("the no-show trigger (Phase 13)", () => {
  it("marking a booking a no-show runs the salon's no-show workflow once and queues one NO_SHOW call", async () => {
    const s = await salonIn(h);
    const made = await call(h, "POST", "/workflows", { token: s.token, body: { name: "After a no-show", triggerType: "appointment.no_show", isActive: true, steps: [{ type: "ai_call", reason: "no_show" }] } });
    expect(made.status).toBe(201);
    // A no-show call can't follow a finished visit.
    const bad = await call(h, "POST", "/workflows", { token: s.token, body: { name: "Bad", triggerType: "appointment.completed", steps: [{ type: "ai_call", reason: "no_show" }] } });
    expect(bad.body.error.fields).toEqual({ "steps.0.reason": ["A no-show call can only follow a missed visit"] });
    const c = await client(s, { phone: phone() });
    const id = await visit(s, c);
    await q("UPDATE appointments SET starts_at = starts_at - interval '30 days', ends_at = ends_at - interval '30 days' WHERE id = $1", [id]);
    await q("UPDATE appointment_items SET starts_at = starts_at - interval '30 days', ends_at = ends_at - interval '30 days' WHERE appointment_id = $1", [id]);
    expect((await call(h, "POST", `/appointments/${id}/no-show`, { token: s.token, body: {} })).body.status).toBe("no_show");
    const runs = await runsOf(s, made.body.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]!.log.map((l) => [l.outcome, l.detail])).toEqual([["call_queued", "no_show"], ["done", undefined]]);
    const rows = await q("SELECT client_id, reason::text, source, ref_type, status::text FROM outbound_calls WHERE tenant_id = $1", [s.tenantId]);
    expect(rows).toEqual([{ client_id: c, reason: "NO_SHOW", source: "workflow", ref_type: "workflow_run", status: "pending" }]);
    // Once per booking: asked again, nothing new.
    expect(await wf.noShow(s.tenantId, id)).toBe(0);
    expect(await q("SELECT count(*)::int AS n FROM outbound_calls WHERE tenant_id = $1", [s.tenantId])).toEqual([{ n: 1 }]);
    // A finished visit doesn't start it.
    const other = await visit(s, c, "12:00");
    await complete(s, other);
    expect(await runsOf(s, made.body.id)).toHaveLength(1);
  });
});
