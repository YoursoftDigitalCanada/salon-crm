// Reviews (PLAN.md §D "Post-visit review request + rating collection", §7 POST /public/:slug/reviews, §11): the client
// rates a completed visit from their manage link or the review link mailed after it; the salon lists, hides, replies
// and removes.
import { ReviewsService } from "../src/modules/reviews/reviews.service";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { expectIsolated } from "./isolation";
import { call, freshIp, type Harness, joinAs, lastMail, openHarness, uniqueEmail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
let phoneN = 0;
const localPhone = () =>
  `96${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;
let hour = 10;

interface Visit {
  ref: string;
  token: string;
  id: string;
  email: string;
}
/** A booking from the salon's page (with an email), optionally completed by the salon. */
async function visit(
  s: Salon,
  opts: { complete?: boolean; lastName?: string; staff?: number } = {},
): Promise<Visit> {
  const email = uniqueEmail("guest");
  const time = `${String((hour++ % 10) + 10).padStart(2, "0")}:00`;
  const r = await call(h, "POST", `/public/${await slugOf(s)}/bookings`, {
    origin: null,
    ip: freshIp(),
    body: {
      serviceIds: [s.svc.cut],
      staffId: s.staff[opts.staff ?? 0],
      startsAt: at(TUESDAY, time),
      firstName: "Ann",
      lastName: opts.lastName ?? "Rao",
      phone: localPhone(),
      email,
    },
  });
  if (r.status !== 201) throw new Error(`book: ${r.status} ${JSON.stringify(r.body)}`);
  const token = new URL(r.body.manageUrl as string).searchParams.get("token")!;
  const id = (
    await q("SELECT id FROM appointments WHERE tenant_id = $1 AND ref_code = $2", [
      s.tenantId,
      r.body.ref,
    ])
  )[0].id as string;
  if (opts.complete !== false) {
    const c = await call(h, "POST", `/appointments/${id}/complete`, { token: s.token, body: {} });
    if (c.status !== 200) throw new Error(`complete: ${c.status} ${JSON.stringify(c.body)}`);
  }
  return { ref: r.body.ref, token, id, email };
}
const submit = async (s: Salon, body: Record<string, unknown>, ip = freshIp()) =>
  call(h, "POST", `/public/${await slugOf(s)}/reviews`, { origin: null, ip, body });
const page = async (s: Salon, v: { ref: string; token: string }, ip = freshIp()) =>
  call(
    h,
    "GET",
    `/public/${await slugOf(s)}/review/${v.ref}?token=${encodeURIComponent(v.token)}`,
    {
      origin: null,
      ip,
    },
  );
const service = () => h.app.get(ReviewsService);
const settings = async (s: Salon, over: Record<string, unknown>) => {
  const cur = (await call(h, "GET", "/booking-settings", { token: s.token })).body;
  return call(h, "PUT", "/booking-settings", { token: s.token, body: { ...cur, ...over } });
};
const audits = async (tenantId: string, action: string) =>
  q("SELECT user_id, entity_id, diff FROM audit_logs WHERE tenant_id = $1 AND action = $2", [
    tenantId,
    action,
  ]);
async function mailTo(to: string, kind: string, ms = 5000) {
  for (const end = Date.now() + ms; Date.now() < end;) {
    const m = await lastMail(h, to, kind);
    if (m) return m;
    await new Promise((r) => setTimeout(r, 50));
  }
  return null;
}

describe("POST /public/:slug/reviews", () => {
  it("a completed visit is rated from the manage link: stored, audited, shown on the page by default", async () => {
    const s = await salonIn(h);
    const v = await visit(s);
    const before = await page(s, v);
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({
      salon: { slug: await slugOf(s) },
      ref: v.ref,
      firstName: "Ann",
      timezone: "Asia/Kolkata",
      services: ["Cut"],
      staff: ["Asha"],
      state: "open",
      rating: null,
    });
    const r = await submit(s, { ref: v.ref, token: v.token, rating: 5, comment: "  Lovely cut  " });
    expect(r.status).toBe(201);
    expect(r.body).toEqual({ thanks: true, googleReviewUrl: null });
    const [row] = await q(
      "SELECT rating, comment, is_public, source, staff_id, client_id, appointment_id FROM reviews WHERE tenant_id = $1",
      [s.tenantId],
    );
    expect(row).toMatchObject({
      rating: 5,
      comment: "Lovely cut",
      is_public: true,
      source: "web",
      staff_id: s.staff[0],
      appointment_id: v.id,
    });
    expect(row.client_id).toEqual(expect.any(String));
    const [log] = await audits(s.tenantId, "review.create");
    expect(log).toMatchObject({
      user_id: null,
      diff: { rating: 5, appointmentId: v.id, isPublic: true },
    });
    expect((await page(s, v)).body).toMatchObject({ state: "reviewed", rating: 5 });
    // 5 stars is no task
    expect(await q("SELECT id FROM tasks WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
  });

  it("the mailed review link works too (and only for its own visit); a private review stays off the page", async () => {
    const s = await salonIn(h);
    const v = await visit(s);
    const w = await visit(s);
    const key = service().keyFor(s.tenantId, v.id);
    expect((await page(s, { ref: w.ref, token: key })).status).toBe(404);
    expect((await submit(s, { ref: w.ref, token: key, rating: 4 })).status).toBe(404);
    const r = await submit(s, { ref: v.ref.toLowerCase(), token: key, rating: 4, publish: false });
    expect(r.status).toBe(201);
    const pub = await call(h, "GET", `/public/${await slugOf(s)}/reviews`, { origin: null });
    expect(pub.body).toMatchObject({ count: 0, average: null, data: [] });
  });

  it("4–5 stars are offered the salon's Google page; 1–2 stars become a task to call back; 3 is neither", async () => {
    const s = await salonIn(h);
    expect((await settings(s, { googleReviewUrl: "https://g.page/r/glow/review" })).status).toBe(
      200,
    );
    const happy = await visit(s);
    const meh = await visit(s);
    const sad = await visit(s, { staff: 1 });
    expect(
      (await submit(s, { ref: happy.ref, token: happy.token, rating: 4 })).body.googleReviewUrl,
    ).toBe("https://g.page/r/glow/review");
    expect(
      (await submit(s, { ref: meh.ref, token: meh.token, rating: 3 })).body.googleReviewUrl,
    ).toBeNull();
    expect(await q("SELECT id FROM tasks WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
    const r = await submit(s, {
      ref: sad.ref,
      token: sad.token,
      rating: 2,
      comment: "Waited 40 minutes",
    });
    expect(r.body).toEqual({ thanks: true, googleReviewUrl: null });
    const tasks = await q(
      "SELECT title, description, priority, appointment_id, client_id, due_at FROM tasks WHERE tenant_id = $1",
      [s.tenantId],
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({
      title: "Ann rated their visit 2★: call them back",
      priority: "high",
      appointment_id: sad.id,
    });
    expect(tasks[0].description).toContain("Cut with Bela");
    expect(tasks[0].description).toContain('"Waited 40 minutes"');
    expect(tasks[0].client_id).toEqual(expect.any(String));
    expect(new Date(tasks[0].due_at).getTime()).toBeGreaterThan(Date.now() + 23 * 3_600_000);
  });

  it("not before the visit is over, not after 60 days, and once per visit (even two at once)", async () => {
    const s = await salonIn(h);
    const early = await visit(s, { complete: false });
    const r1 = await submit(s, { ref: early.ref, token: early.token, rating: 5 });
    expect([r1.status, r1.body.error.code]).toEqual([409, "NOT_YET"]);
    expect((await page(s, early)).body.state).toBe("not_yet");

    const old = await visit(s);
    await q(
      "UPDATE appointments SET starts_at = now() - interval '61 days 1 hour', ends_at = now() - interval '61 days' WHERE id = $1",
      [old.id],
    );
    const r2 = await submit(s, { ref: old.ref, token: old.token, rating: 5 });
    expect([r2.status, r2.body.error.code]).toEqual([409, "TOO_LATE"]);
    expect((await page(s, old)).body.state).toBe("too_late");
    await q(
      "UPDATE appointments SET starts_at = now() - interval '59 days 1 hour', ends_at = now() - interval '59 days' WHERE id = $1",
      [old.id],
    );
    expect((await submit(s, { ref: old.ref, token: old.token, rating: 5 })).status).toBe(201);

    const v = await visit(s);
    const both = await Promise.all([
      submit(s, { ref: v.ref, token: v.token, rating: 5 }),
      submit(s, { ref: v.ref, token: service().keyFor(s.tenantId, v.id), rating: 1 }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    expect(both.find((r) => r.status === 409)!.body.error.code).toBe("ALREADY_REVIEWED");
    const again = await submit(s, { ref: v.ref, token: v.token, rating: 3 });
    expect([again.status, again.body.error.code]).toEqual([409, "ALREADY_REVIEWED"]);
    expect(await q("SELECT id FROM reviews WHERE appointment_id = $1", [v.id])).toHaveLength(1);
  });

  it("a wrong token, another salon's slug or a removed visit is the same 404; bad input is 400 with fields", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const v = await visit(s);
    const wrong = `${v.token.slice(0, -2)}${v.token.endsWith("AA") ? "BB" : "AA"}`;
    for (const [salon, token] of [
      [s, wrong],
      [other, v.token],
      [other, service().keyFor(s.tenantId, v.id)],
    ] as const) {
      const r = await submit(salon, { ref: v.ref, token, rating: 5 });
      expect([r.status, r.body.error?.message]).toEqual([404, "We couldn't find that visit"]);
      expect((await page(salon, { ref: v.ref, token })).status).toBe(404);
    }
    const bad = await submit(s, {
      ref: v.ref,
      token: "short",
      rating: 6,
      comment: "x".repeat(2001),
    });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual(["comment", "rating", "token"]);
    expect((await submit(s, { ref: v.ref, token: v.token, rating: 0 })).status).toBe(400);
    expect((await submit(s, { ref: v.ref, token: v.token, rating: 2.5 })).status).toBe(400);
    expect(
      (await call(h, "GET", `/public/${await slugOf(s)}/review/${v.ref}`, { origin: null })).status,
    ).toBe(400);
    const nowhere = await call(h, "POST", "/public/no-such-salon-here/reviews", {
      origin: null,
      ip: freshIp(),
      body: { ref: v.ref, token: v.token, rating: 5 },
    });
    expect(nowhere.status).toBe(404);

    await q("UPDATE appointments SET deleted_at = now() WHERE id = $1", [v.id]);
    expect((await submit(s, { ref: v.ref, token: v.token, rating: 5 })).status).toBe(404);
    expect(await q("SELECT id FROM reviews WHERE tenant_id = $1", [s.tenantId])).toEqual([]);
  });

  it("guessing is slowed down: the 11th try from one address in 10 minutes is 429", async () => {
    const s = await salonIn(h);
    const v = await visit(s);
    const ip = freshIp();
    for (let i = 0; i < 10; i++)
      expect((await submit(s, { ref: "Z99999", token: v.token, rating: 5 }, ip)).status).toBe(404);
    const r = await submit(s, { ref: v.ref, token: v.token, rating: 5 }, ip);
    expect(r.status).toBe(429);
    expect(Number(r.headers["retry-after"])).toBeGreaterThan(0);
    expect((await submit(s, { ref: v.ref, token: v.token, rating: 5 })).status).toBe(201);
  });
});

describe("GET /public/:slug/reviews", () => {
  it("published reviews, newest first, short names, the average of them; hidden and removed ones are left out", async () => {
    const s = await salonIn(h);
    const a = await visit(s, { lastName: "rao" });
    const b = await visit(s, { lastName: "" });
    const c = await visit(s);
    const d = await visit(s);
    await submit(s, { ref: a.ref, token: a.token, rating: 5, comment: "Great" });
    await submit(s, { ref: b.ref, token: b.token, rating: 4 });
    await submit(s, { ref: c.ref, token: c.token, rating: 1, publish: false });
    await submit(s, { ref: d.ref, token: d.token, rating: 2 });
    await q("UPDATE reviews SET deleted_at = now() WHERE appointment_id = $1", [d.id]);
    await q("UPDATE reviews SET replied_text = 'Thank you!' WHERE appointment_id = $1", [a.id]);
    const r = await call(h, "GET", `/public/${await slugOf(s)}/reviews`, { origin: null });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ average: 4.5, count: 2, next: null });
    expect(r.body.data).toEqual([
      expect.objectContaining({
        rating: 4,
        name: "Ann",
        comment: null,
        staffName: "Asha",
        reply: null,
      }),
      expect.objectContaining({ rating: 5, name: "Ann R.", comment: "Great", reply: "Thank you!" }),
    ]);
    const text = JSON.stringify(r.body);
    for (const secret of [a.email, a.id, "client", "phone", s.tenantId])
      expect(text).not.toContain(secret);
    const p1 = await call(h, "GET", `/public/${await slugOf(s)}/reviews?limit=1`, { origin: null });
    expect(p1.body.data).toHaveLength(1);
    const p2 = await call(
      h,
      "GET",
      `/public/${await slugOf(s)}/reviews?limit=1&before=${encodeURIComponent(p1.body.next)}`,
      { origin: null },
    );
    expect(p2.body.data.map((x: { rating: number }) => x.rating)).toEqual([5]);
    expect(
      (await call(h, "GET", `/public/${await slugOf(s)}/reviews?limit=99`, { origin: null }))
        .status,
    ).toBe(400);
    expect(
      (await call(h, "GET", "/public/no-such-salon-here/reviews", { origin: null })).status,
    ).toBe(404);
  });
});

describe("the salon's reviews", () => {
  it("lists with the average and count per star, filters; reception may read but not change; staff may not read", async () => {
    const s = await salonIn(h);
    for (const [rating, staff] of [
      [5, 0],
      [4, 1],
      [1, 0],
    ] as const) {
      const v = await visit(s, { staff });
      await submit(s, { ref: v.ref, token: v.token, rating, publish: rating > 1 });
    }
    const r = await call(h, "GET", "/reviews", { token: s.token });
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({
      average: 3.3,
      count: 3,
      byRating: { 1: 1, 2: 0, 3: 0, 4: 1, 5: 1 },
    });
    expect(r.body.data[0]).toMatchObject({
      rating: 1,
      isPublic: false,
      clientName: "Ann Rao",
      staffName: "Asha",
      refCode: expect.any(String),
      source: "web",
    });
    const only = async (qs: string) =>
      (await call(h, "GET", `/reviews?${qs}`, { token: s.token })).body.data.map(
        (x: { rating: number }) => x.rating,
      );
    expect(await only("rating=4")).toEqual([4]);
    expect(await only(`staffId=${s.staff[0]}`)).toEqual([1, 5]);
    expect(await only("isPublic=false")).toEqual([1]);
    expect(await only("isPublic=true")).toEqual([4, 5]);
    expect((await call(h, "GET", "/reviews?rating=9", { token: s.token })).status).toBe(400);
    expect((await call(h, "GET", "/reviews")).status).toBe(401);

    const desk = await joinAs(h, s.token, "receptionist");
    expect((await call(h, "GET", "/reviews", { token: desk.token })).status).toBe(200);
    const id = r.body.data[0].id as string;
    expect(
      (await call(h, "PATCH", `/reviews/${id}`, { token: desk.token, body: { isPublic: true } }))
        .status,
    ).toBe(403);
    expect((await call(h, "DELETE", `/reviews/${id}`, { token: desk.token })).status).toBe(403);
    const stylist = await joinAs(h, s.token, "staff");
    expect((await call(h, "GET", "/reviews", { token: stylist.token })).status).toBe(403);
  });

  it("shows or hides one, replies and takes the reply back, removes it: all audited; removed ones are gone everywhere", async () => {
    const s = await salonIn(h);
    const v = await visit(s);
    await submit(s, { ref: v.ref, token: v.token, rating: 5, publish: false });
    const id = (await call(h, "GET", "/reviews", { token: s.token })).body.data[0].id as string;

    const shown = await call(h, "PATCH", `/reviews/${id}`, {
      token: s.token,
      body: { isPublic: true, reply: "  Thanks Ann!  " },
    });
    expect(shown.status).toBe(200);
    expect(shown.body).toMatchObject({
      isPublic: true,
      reply: "Thanks Ann!",
      repliedAt: expect.any(String),
    });
    const pub = await call(h, "GET", `/public/${await slugOf(s)}/reviews`, { origin: null });
    expect(pub.body.data[0]).toMatchObject({ reply: "Thanks Ann!" });
    const unreplied = await call(h, "PATCH", `/reviews/${id}`, {
      token: s.token,
      body: { reply: null },
    });
    expect(unreplied.body).toMatchObject({ reply: null, repliedAt: null });
    const logs = await audits(s.tenantId, "review.update");
    expect(logs).toHaveLength(2);
    expect(logs[0].diff).toEqual({
      isPublic: { from: false, to: true },
      reply: { from: null, to: "Thanks Ann!" },
    });

    const nothing = await call(h, "PATCH", `/reviews/${id}`, { token: s.token, body: {} });
    expect(nothing.status).toBe(400);
    const long = await call(h, "PATCH", `/reviews/${id}`, {
      token: s.token,
      body: { reply: "x".repeat(2001) },
    });
    expect(Object.keys(long.body.error.fields)).toEqual(["reply"]);
    expect(
      (await call(h, "PATCH", "/reviews/not-a-uuid", { token: s.token, body: { isPublic: true } }))
        .status,
    ).toBe(400);

    expect((await call(h, "DELETE", `/reviews/${id}`, { token: s.token })).status).toBe(204);
    expect((await call(h, "DELETE", `/reviews/${id}`, { token: s.token })).status).toBe(404);
    expect(
      (await call(h, "PATCH", `/reviews/${id}`, { token: s.token, body: { isPublic: false } }))
        .status,
    ).toBe(404);
    expect((await call(h, "GET", "/reviews", { token: s.token })).body).toMatchObject({
      count: 0,
      data: [],
    });
    expect(
      (await call(h, "GET", `/public/${await slugOf(s)}/reviews`, { origin: null })).body.count,
    ).toBe(0);
    expect(await audits(s.tenantId, "review.delete")).toHaveLength(1);
    // removed, so the visit may be rated again
    expect((await submit(s, { ref: v.ref, token: v.token, rating: 4 })).status).toBe(201);
  });

  it("another salon can't see, change or remove them", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const v = await visit(s);
    await submit(s, { ref: v.ref, token: v.token, rating: 5 });
    const id = (await call(h, "GET", "/reviews", { token: s.token })).body.data[0].id as string;
    expect((await call(h, "GET", "/reviews", { token: other.token })).body.count).toBe(0);
    await expectIsolated(h, other.token, [
      { method: "PATCH", url: `/reviews/${id}`, body: { isPublic: false } },
      { method: "DELETE", url: `/reviews/${id}` },
    ]);
    expect((await q("SELECT is_public, deleted_at FROM reviews WHERE id = $1", [id]))[0]).toEqual({
      is_public: true,
      deleted_at: null,
    });
  });
});

describe("the review request after a visit", () => {
  it("completing a visit mails the client a review link after the salon's delay; the link rates that visit", async () => {
    const s = await salonIn(h);
    expect((await settings(s, { reviewRequestDelayH: 0 })).status).toBe(200);
    const v = await visit(s);
    const m = await mailTo(v.email, "review_request");
    expect(m).not.toBeNull();
    expect(m!.subject).toMatch(/^How was your visit to /);
    const link = new URL(m!.link);
    expect(link.pathname).toBe(`/review/${await slugOf(s)}/${v.ref}`);
    expect(link.searchParams.get("token")).toBe(service().keyFor(s.tenantId, v.id));
    expect(
      (await q("SELECT review_requested_at FROM appointments WHERE id = $1", [v.id]))[0]
        .review_requested_at,
    ).not.toBeNull();
    // asked once: a second run (or a second completion) sends nothing
    expect(await service().request(s.tenantId, v.id)).toBe("skipped");
    expect(
      (await submit(s, { ref: v.ref, token: link.searchParams.get("token")!, rating: 5 })).status,
    ).toBe(201);
  });

  it("not asked: when the salon turned requests off, with no email or phone, when already reviewed, or for a visit not completed", async () => {
    const s = await salonIn(h);
    const notDone = await visit(s, { complete: false });
    expect(await service().request(s.tenantId, notDone.id)).toBe("skipped");

    const reviewed = await visit(s);
    await submit(s, { ref: reviewed.ref, token: reviewed.token, rating: 5 });
    expect(await service().request(s.tenantId, reviewed.id)).toBe("skipped");

    const noEmail = await visit(s);
    await q(
      "UPDATE clients SET email = NULL, phone_e164 = NULL WHERE id = (SELECT client_id FROM appointments WHERE id = $1)",
      [noEmail.id],
    );
    expect(await service().request(s.tenantId, noEmail.id)).toBe("skipped");

    expect((await settings(s, { reviewRequests: false, reviewRequestDelayH: 0 })).status).toBe(200);
    const off = await visit(s);
    expect(await service().request(s.tenantId, off.id)).toBe("skipped");
    await new Promise((r) => setTimeout(r, 300));
    for (const v of [notDone, reviewed, noEmail, off])
      expect(await lastMail(h, v.email, "review_request")).toBeNull();

    await settings(s, { reviewRequests: true });
    const ok = await visit(s, { complete: false });
    await q("UPDATE appointments SET status = 'completed' WHERE id = $1", [ok.id]);
    expect(await service().request(s.tenantId, ok.id)).toBe("sent");
  });

  it("booking settings: a Google review link must be https ('' clears it); the delay is 0–168 hours", async () => {
    const s = await salonIn(h);
    const d = await call(h, "GET", "/booking-settings", { token: s.token });
    expect(d.body).toMatchObject({
      googleReviewUrl: null,
      reviewRequests: true,
      reviewRequestDelayH: 2,
    });
    const bad = await settings(s, { googleReviewUrl: "http://g.page/x", reviewRequestDelayH: 169 });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields).sort()).toEqual([
      "googleReviewUrl",
      "reviewRequestDelayH",
    ]);
    expect((await settings(s, { googleReviewUrl: "https://g.page/x" })).body.googleReviewUrl).toBe(
      "https://g.page/x",
    );
    expect((await settings(s, { googleReviewUrl: "" })).body.googleReviewUrl).toBeNull();
    expect((await settings(s, { reviewRequestDelayH: -1 })).status).toBe(400);
  });
});
