// Booking from the public page (PLAN.md §D, §7 "Public"): POST /public/:slug/otp and POST /public/:slug/bookings.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { at, nextWeekday, type Salon, salonIn } from "./booking-fixtures";
import { call, freshIp, type Harness, openHarness } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
const TUESDAY = nextWeekday(2);
const WEDNESDAY = nextWeekday(3);
const slugOf = async (s: Salon) =>
  (await q("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))[0].slug as string;
let phoneN = 0;
/** A different Indian mobile number each time, written the local way. */
const localPhone = () =>
  `98${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++phoneN % 100).padStart(2, "0")}`;
const e164 = (local: string) => `+91${local.replace(/\D/g, "")}`;

function bookAt(
  s: Salon,
  slug: string,
  over: Record<string, unknown> = {},
  opts: { ip?: string; key?: string } = {},
) {
  return call(h, "POST", `/public/${slug}/bookings`, {
    origin: null,
    ip: opts.ip ?? freshIp(),
    headers: opts.key ? { "idempotency-key": opts.key } : {},
    body: {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "10:00"),
      firstName: "Ann",
      lastName: "Rao",
      phone: localPhone(),
      ...over,
    },
  });
}
const sms = async (to: string) =>
  (await call(h, "GET", `/dev/sms?to=${encodeURIComponent(to)}`, { origin: null })).body.data as {
    text: string;
    kind: string;
  }[];
const codeIn = (text: string) => /^(\d{6}) /.exec(text)![1]!;

describe("POST /public/:slug/bookings", () => {
  it("books with a name and a phone: a new client, an online booking, the manage link once; audited; the time is gone", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const phone = "98123 45678";
    const r = await bookAt(s, slug, {
      phone,
      email: "Ann@Example.test",
      notes: "First visit",
      optInMarketing: true,
    });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({
      ref: expect.stringMatching(/^A\d{5}$/),
      status: "confirmed",
      startsAt: at(TUESDAY, "10:00"),
      total: "500.00",
      items: [{ serviceName: "Cut", staffName: "Asha", price: "500" }],
    });
    const url = new URL(r.body.manageUrl as string);
    expect(url.pathname).toBe(`/manage/${r.body.ref}`);
    const token = url.searchParams.get("token")!;
    expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const appt = (
      await q(
        "SELECT id, source, manage_token_hash, notes, client_id FROM appointments WHERE tenant_id = $1",
        [s.tenantId],
      )
    )[0];
    expect(appt.source).toBe("online");
    expect(appt.notes).toBe("First visit");
    expect(appt.manage_token_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(appt.manage_token_hash).not.toContain(token);
    const client = (
      await q(
        "SELECT first_name, last_name, phone_e164, email, source, opt_in_marketing FROM clients WHERE id = $1",
        [appt.client_id],
      )
    )[0];
    expect(client).toEqual({
      first_name: "Ann",
      last_name: "Rao",
      phone_e164: "+919812345678",
      email: "ann@example.test",
      source: "online booking",
      opt_in_marketing: true,
    });
    const audit = await q(
      "SELECT action, user_id FROM audit_logs WHERE tenant_id = $1 AND action IN ('client.create','appointment.create') ORDER BY created_at",
      [s.tenantId],
    );
    expect(audit).toEqual([
      { action: "client.create", user_id: null },
      { action: "appointment.create", user_id: null },
    ]);
    const free = await call(
      h,
      "GET",
      `/public/${slug}/availability?serviceIds=${s.svc.cut}&staffId=${s.staff[0]}&date=${TUESDAY}`,
      { origin: null },
    );
    expect(free.body.slots.map((x: { time: string }) => x.time)).not.toContain("10:00");
    // it shows on the salon's calendar like any other booking
    const cal = await call(h, "GET", `/appointments/${appt.id}`, { token: s.token });
    expect(cal.body).toMatchObject({ source: "online", client: { name: "Ann Rao" } });
  });

  it("a returning client is found by phone: their name isn't changed from outside; only a missing email and a yes to offers are taken", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const phone = localPhone();
    const id = (
      await call(h, "POST", "/clients", {
        token: s.token,
        body: { firstName: "Priya", lastName: "Shah", phone: e164(phone) },
      })
    ).body.id;
    await call(h, "POST", "/clients", {
      token: s.token,
      body: { firstName: "Other", email: "taken@example.test" },
    });
    const a = await bookAt(s, slug, {
      phone,
      firstName: "Mallory",
      lastName: "X",
      email: "taken@example.test",
    });
    expect(a.status).toBe(201);
    const b = await bookAt(s, slug, {
      phone: e164(phone),
      firstName: "Mallory",
      startsAt: at(TUESDAY, "11:00"),
      email: "priya@example.test",
      optInMarketing: true,
    });
    expect(b.status).toBe(201);
    const c = await bookAt(s, slug, {
      phone,
      startsAt: at(TUESDAY, "12:00"),
      email: "else@example.test",
      optInMarketing: false,
    });
    expect(c.status).toBe(201);
    const row = (
      await q("SELECT first_name, last_name, email, opt_in_marketing FROM clients WHERE id = $1", [
        id,
      ])
    )[0];
    expect(row).toEqual({
      first_name: "Priya",
      last_name: "Shah",
      email: "priya@example.test",
      opt_in_marketing: true,
    });
    expect(
      (await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1", [s.tenantId]))[0].n,
    ).toBe(2);
    expect(
      (
        await q(
          "SELECT count(DISTINCT client_id)::int AS n FROM appointments WHERE tenant_id = $1",
          [s.tenantId],
        )
      )[0].n,
    ).toBe(1);
  });

  it("the salon's online rules: pending when it confirms by hand; too soon, too far, off the grid and taken are 409", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await q("UPDATE booking_settings SET auto_confirm = false WHERE tenant_id = $1", [s.tenantId]);
    const p = await bookAt(s, slug);
    expect(p.status).toBe(201);
    expect(p.body.status).toBe("pending");
    expect(
      (await q("SELECT status FROM appointment_items WHERE tenant_id = $1", [s.tenantId]))[0]
        .status,
    ).toBe("pending");
    const far = new Date(Date.now() + 70 * 86_400_000);
    while (far.getUTCDay() === 0) far.setUTCDate(far.getUTCDate() + 1);
    for (const startsAt of [
      new Date(Date.now() + 10 * 60_000).toISOString(), // inside the hour's notice
      at(far.toISOString().slice(0, 10), "10:00"), // past 60 days
      at(TUESDAY, "10:07"), // not a slot
      at(TUESDAY, "10:00"), // just booked
      at(TUESDAY, "21:00"), // closed
    ]) {
      const r = await bookAt(s, slug, { startsAt });
      expect([startsAt, r.status, r.body.error?.code]).toEqual([startsAt, 409, "SLOT_TAKEN"]);
    }
    // signed-in staff may still book past 60 days
    expect(
      (
        await call(h, "POST", "/appointments", {
          token: s.token,
          body: {
            serviceIds: [s.svc.cut],
            staffId: s.staff[0],
            startsAt: at(far.toISOString().slice(0, 10), "10:00"),
          },
        })
      ).status,
    ).toBe(201);
  });

  it("'any stylist' picks someone free; refused when the salon wants a choice; hidden or other salon's services and stylists are 404", async () => {
    const s = await salonIn(h);
    const other = await salonIn(h);
    const slug = await slugOf(s);
    const any = await bookAt(s, slug, { staffId: "any" });
    expect(any.status).toBe(201);
    expect(["Asha", "Bela"]).toContain(any.body.items[0].staffName);
    const hidden = (
      await call(h, "POST", "/services", {
        token: s.token,
        body: { name: "Staff only", durationMin: 30, price: "100", onlineBookable: false },
      })
    ).body.id;
    for (const over of [
      { serviceIds: [hidden] },
      { serviceIds: [other.svc.cut] },
      { staffId: other.staff[0] },
    ])
      expect((await bookAt(s, slug, over)).status).toBe(404);
    await q("UPDATE booking_settings SET allow_any_staff = false WHERE tenant_id = $1", [
      s.tenantId,
    ]);
    expect((await bookAt(s, slug, { staffId: "any", startsAt: at(TUESDAY, "15:00") })).status).toBe(
      404,
    );
    expect(
      (
        await q("SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1", [
          other.tenantId,
        ])
      )[0].n,
    ).toBe(0);
  });

  it("from the widget on the salon's own website: the booking's source says so; anything else is 400", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const r = await bookAt(s, slug, { via: "widget" });
    expect(r.status).toBe(201);
    const page = await bookAt(s, slug, { via: "page", startsAt: at(TUESDAY, "11:00") });
    expect(page.status).toBe(201);
    const rows = await q(
      "SELECT ref_code, source FROM appointments WHERE tenant_id = $1 ORDER BY starts_at",
      [s.tenantId],
    );
    expect(rows).toEqual([
      { ref_code: r.body.ref, source: "widget" },
      { ref_code: page.body.ref, source: "online" },
    ]);
    const id = (await q("SELECT id FROM appointments WHERE ref_code = $1 AND tenant_id = $2", [r.body.ref, s.tenantId]))[0].id;
    expect((await call(h, "GET", `/appointments/${id}`, { token: s.token })).body.source).toBe("widget");
    // a caller can't pick any other source (staff, voice …)
    const bad = await bookAt(s, slug, { via: "staff", startsAt: at(TUESDAY, "12:00") });
    expect(bad.status).toBe(400);
    expect(Object.keys(bad.body.error.fields)).toEqual(["via"]);
  });

  it("validation: 400 with each field; a phone that can't be read is a field error", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const r = await call(h, "POST", `/public/${slug}/bookings`, {
      origin: null,
      ip: freshIp(),
      body: {
        serviceIds: [],
        startsAt: "tuesday",
        firstName: " ",
        phone: "12",
        email: "nope",
        otpCode: "12ab",
        notes: "x".repeat(501),
      },
    });
    expect(r.status).toBe(400);
    expect(Object.keys(r.body.error.fields).sort()).toEqual([
      "email",
      "firstName",
      "notes",
      "otpCode",
      "phone",
      "serviceIds",
      "startsAt",
    ]);
    const bad = await bookAt(s, slug, { phone: "12345 6" });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ phone: ["That doesn't look like a phone number"] });
    // Hindi and emoji names are fine
    const ok = await bookAt(s, slug, { firstName: "प्रिया", lastName: "शर्मा 🌸" });
    expect(ok.status).toBe(201);
  });

  it("two people for the last place: one 201, one 409; one phone booking twice at once makes one client; a repeated key books once", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const [a, b] = await Promise.all([bookAt(s, slug), bookAt(s, slug)]);
    expect([a.status, b.status].sort()).toEqual([201, 409]);
    const phone = localPhone();
    const both = await Promise.all([
      bookAt(s, slug, { phone, startsAt: at(TUESDAY, "13:00") }),
      bookAt(s, slug, { phone, startsAt: at(TUESDAY, "14:00") }),
    ]);
    expect(both.map((x) => x.status)).toEqual([201, 201]);
    expect(
      (
        await q("SELECT count(*)::int AS n FROM clients WHERE tenant_id = $1 AND phone_e164 = $2", [
          s.tenantId,
          e164(phone),
        ])
      )[0].n,
    ).toBe(1);
    const key = `k-${Date.now()}`;
    const body = { phone: localPhone(), startsAt: at(WEDNESDAY, "10:00") };
    const first = await bookAt(s, slug, body, { key });
    const again = await bookAt(s, slug, body, { key });
    expect(first.status).toBe(201);
    expect(again.body.ref).toBe(first.body.ref);
    expect(
      (
        await q(
          "SELECT count(*)::int AS n FROM appointments WHERE tenant_id = $1 AND starts_at = $2",
          [s.tenantId, at(WEDNESDAY, "10:00")],
        )
      )[0].n,
    ).toBe(1);
  });

  it("a read-only salon takes no bookings (403); a suspended or unknown one is 404; 20 tries an address per 10 minutes", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await q("UPDATE tenants SET status = 'read_only' WHERE id = $1", [s.tenantId]);
    const ro = await bookAt(s, slug);
    expect(ro.status).toBe(403);
    expect(ro.body.error.code).toBe("BOOKINGS_CLOSED");
    await q("UPDATE tenants SET status = 'suspended' WHERE id = $1", [s.tenantId]);
    expect((await bookAt(s, slug)).status).toBe(404);
    expect((await bookAt(s, "no-such-salon-here")).status).toBe(404);

    await q("UPDATE tenants SET status = 'active' WHERE id = $1", [s.tenantId]);
    const ip = freshIp();
    for (let i = 0; i < 20; i++)
      expect((await bookAt(s, slug, { phone: "12345 6" }, { ip })).status).toBe(400);
    const r = await bookAt(s, slug, {}, { ip });
    expect(r.status).toBe(429);
    expect((await bookAt(s, slug, {}, { ip: freshIp() })).status).toBe(201);
  });
});

describe("one-time codes (when the salon asks for them)", () => {
  it("no code: asked for one; a code is texted; a wrong one is refused; the right one books; the phone stays verified a while", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await q("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [s.tenantId]);
    const phone = localPhone();
    const none = await bookAt(s, slug, { phone });
    expect(none.status).toBe(400);
    expect(none.body.error).toMatchObject({
      code: "OTP_REQUIRED",
      fields: { otpCode: ["Enter the code we texted you"] },
    });
    const sent = await call(h, "POST", `/public/${slug}/otp`, {
      origin: null,
      ip: freshIp(),
      body: { phone },
    });
    expect(sent.status).toBe(200);
    expect(sent.body).toEqual({ sent: true, expiresInS: 600 });
    const [msg] = await sms(e164(phone));
    expect(msg!.kind).toBe("booking_otp");
    expect(msg!.text).toMatch(/^\d{6} is your code to book at .+\. It expires in 10 minutes\.$/);
    const code = codeIn(msg!.text);
    // only a keyed hash is kept
    const stored = await h.redis.hgetall(`otp:${s.tenantId}:${e164(phone)}`);
    expect(JSON.stringify(stored)).not.toContain(code);
    const wrong = await bookAt(s, slug, {
      phone,
      otpCode: code === "123456" ? "654321" : "123456",
    });
    expect(wrong.status).toBe(400);
    expect(wrong.body.error.code).toBe("OTP_WRONG");
    expect((await bookAt(s, slug, { phone, otpCode: code })).status).toBe(201);
    // another time, same phone: no new code texted for half an hour, but the same code must come with it (Phase 17 QA
    // review, a deliberate change: a verified phone used to book with no code, or any code, for those 30 minutes)
    expect((await bookAt(s, slug, { phone, startsAt: at(TUESDAY, "11:00") })).body.error.code).toBe("OTP_REQUIRED");
    expect((await bookAt(s, slug, { phone, startsAt: at(TUESDAY, "11:00"), otpCode: code === "000000" ? "111111" : "000000" })).body.error.code).toBe("OTP_WRONG");
    expect((await bookAt(s, slug, { phone, startsAt: at(TUESDAY, "11:00"), otpCode: code })).status).toBe(201);
    // the code was used up
    expect((await bookAt(s, slug, { phone: localPhone(), otpCode: code })).body.error.code).toBe(
      "OTP_EXPIRED",
    );
  });

  it("five wrong tries use the code up; a new code replaces the old; an expired code is refused", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    await q("UPDATE booking_settings SET require_otp = true WHERE tenant_id = $1", [s.tenantId]);
    const phone = localPhone();
    await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: freshIp(), body: { phone } });
    const code = codeIn((await sms(e164(phone)))[0]!.text);
    const wrong = code === "000000" ? "111111" : "000000";
    const tries = await Promise.all(
      Array.from({ length: 6 }, () => bookAt(s, slug, { phone, otpCode: wrong })),
    );
    expect(tries.map((t) => t.body.error.code).sort()).toEqual([
      "OTP_EXPIRED",
      "OTP_WRONG",
      "OTP_WRONG",
      "OTP_WRONG",
      "OTP_WRONG",
      "OTP_WRONG",
    ]);
    expect((await bookAt(s, slug, { phone, otpCode: code })).body.error.code).toBe("OTP_EXPIRED");

    await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: freshIp(), body: { phone } });
    const first = codeIn((await sms(e164(phone)))[0]!.text);
    await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: freshIp(), body: { phone } });
    const second = codeIn((await sms(e164(phone)))[0]!.text);
    if (first !== second)
      expect((await bookAt(s, slug, { phone, otpCode: first })).body.error.code).toBe("OTP_WRONG");
    await h.redis.del(`otp:${s.tenantId}:${e164(phone)}`); // ten minutes went by
    expect((await bookAt(s, slug, { phone, otpCode: second })).body.error.code).toBe("OTP_EXPIRED");
  });

  it("SMS pumping protection: 3 codes a phone per salon in 10 minutes, 10 an address an hour; bad phones and salons refused", async () => {
    const s = await salonIn(h);
    const slug = await slugOf(s);
    const phone = localPhone();
    for (let i = 0; i < 3; i++)
      expect(
        (
          await call(h, "POST", `/public/${slug}/otp`, {
            origin: null,
            ip: freshIp(),
            body: { phone },
          })
        ).status,
      ).toBe(200);
    const fourth = await call(h, "POST", `/public/${slug}/otp`, {
      origin: null,
      ip: freshIp(),
      body: { phone },
    });
    expect(fourth.status).toBe(429);
    expect(fourth.headers["retry-after"]).toBeDefined();
    expect(await sms(e164(phone))).toHaveLength(3);

    const ip = freshIp();
    for (let i = 0; i < 10; i++)
      expect(
        (
          await call(h, "POST", `/public/${slug}/otp`, {
            origin: null,
            ip,
            body: { phone: localPhone() },
          })
        ).status,
      ).toBe(200);
    expect(
      (
        await call(h, "POST", `/public/${slug}/otp`, {
          origin: null,
          ip,
          body: { phone: localPhone() },
        })
      ).status,
    ).toBe(429);

    const bad = await call(h, "POST", `/public/${slug}/otp`, {
      origin: null,
      ip: freshIp(),
      body: { phone: "12345 6" },
    });
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields.phone).toBeDefined();
    expect(
      (await call(h, "POST", `/public/${slug}/otp`, { origin: null, ip: freshIp(), body: {} }))
        .status,
    ).toBe(400);
    expect(
      (
        await call(h, "POST", "/public/no-such-salon-here/otp", {
          origin: null,
          ip: freshIp(),
          body: { phone: localPhone() },
        })
      ).status,
    ).toBe(404);
  });
});

describe("Turnstile (with a secret set)", () => {
  let th: Harness;
  let fake: Server;
  const seen: URLSearchParams[] = [];
  beforeAll(async () => {
    fake = createServer((req, res) => {
      let b = "";
      req.on("data", (c) => (b += c));
      req.on("end", () => {
        const f = new URLSearchParams(b);
        seen.push(f);
        // Phase 17 review: Turnstile answers with the widget's action and the page's host name, and the API checks
        // both; this stand-in reads the action from the token ("human-token:otp").
        const [token, action] = (f.get("response") ?? "").split(":");
        const ok = f.get("secret") === "test-secret" && token === "human-token";
        res
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(ok ? { success: true, hostname: "localhost", action } : { success: false }));
      });
    });
    await new Promise<void>((r) => fake.listen(0, "127.0.0.1", r));
    th = await openHarness({
      TURNSTILE_SECRET: "test-secret",
      TURNSTILE_SITE_KEY: "site-key",
      TURNSTILE_VERIFY_URL: `http://127.0.0.1:${(fake.address() as AddressInfo).port}/siteverify`,
    });
  });
  afterAll(async () => {
    await th.close();
    await new Promise<void>((r) => fake.close(() => r()));
  });

  it("no token or a bad one is 403 CAPTCHA_FAILED (nothing texted or booked); a good one passes, with the client's address", async () => {
    // Phase 17: signup has the bot check too (review log #80), so the salon is made with a good token.
    const s = await salonIn(th, { captchaToken: "human-token:signup" });
    const slug = (await th.owner.query("SELECT slug FROM tenants WHERE id = $1", [s.tenantId]))
      .rows[0].slug as string;
    const ip = freshIp();
    expect(
      (await call(th, "GET", `/public/${slug}`, { origin: null })).body.booking.turnstileSiteKey,
    ).toBe("site-key");
    const post = (url: string, body: Record<string, unknown>) =>
      call(th, "POST", `/public/${slug}${url}`, { origin: null, ip, body });
    const phone = localPhone();
    for (const turnstileToken of [undefined, "robot"]) {
      const r = await post("/otp", { phone, turnstileToken });
      expect(r.status).toBe(403);
      expect(r.body.error.code).toBe("CAPTCHA_FAILED");
    }
    expect((await post("/otp", { phone, turnstileToken: "human-token:otp" })).status).toBe(200);
    expect(seen.at(-1)!.get("remoteip")).toBe(ip);
    const booking = {
      serviceIds: [s.svc.cut],
      staffId: s.staff[0],
      startsAt: at(TUESDAY, "10:00"),
      firstName: "Ann",
      phone,
    };
    expect((await post("/bookings", booking)).status).toBe(403);
    expect((await post("/bookings", { ...booking, turnstileToken: "human-token:booking" })).status).toBe(
      201,
    );
  });
});
