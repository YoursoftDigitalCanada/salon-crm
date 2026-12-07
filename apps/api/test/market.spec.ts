// Canada first, India second (PLAN.md §0, review log #25): what a new salon starts with.
import { call, freshIp, type Harness, login, openHarness, PASSWORD, uniqueEmail } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const signUp = async (over: Record<string, unknown>) => {
  const r = await call(h, "POST", "/auth/register", {
    ip: freshIp(),
    body: {
      name: "Owner",
      email: uniqueEmail("market"),
      password: PASSWORD,
      businessName: "Maple Cuts",
      ...over,
    },
  });
  expect(r.status).toBe(201);
  return r;
};
const salonOf = async (tenantId: string) => {
  const t = (
    await h.owner.query("SELECT country, currency, timezone, locale FROM tenants WHERE id = $1", [
      tenantId,
    ])
  ).rows[0];
  const b = (
    await h.owner.query("SELECT timezone FROM branches WHERE tenant_id = $1", [tenantId])
  ).rows.map((r) => r.timezone);
  const tax = (
    await h.owner.query(
      "SELECT name, rate::text AS rate, is_inclusive FROM tax_rates WHERE tenant_id = $1",
      [tenantId],
    )
  ).rows;
  return { ...t, branches: b, tax };
};

describe("a new salon's country, currency, time zone and tax", () => {
  it("with nothing said: Canada, CAD, Toronto time, English; no tax rate yet (it depends on the province)", async () => {
    const r = await signUp({});
    expect(await salonOf(r.body.tenant.id)).toEqual({
      country: "CA",
      currency: "CAD",
      timezone: "America/Toronto",
      locale: "en",
      branches: ["America/Toronto"],
      tax: [],
    });
  });

  it("a Canadian browser's own zone is kept; an Indian one makes an India salon (INR, GST 18% included)", async () => {
    const van = await signUp({ timezone: "America/Vancouver" });
    expect(await salonOf(van.body.tenant.id)).toMatchObject({
      country: "CA",
      currency: "CAD",
      timezone: "America/Vancouver",
      branches: ["America/Vancouver"],
    });
    const ind = await signUp({ timezone: "Asia/Kolkata" });
    expect(await salonOf(ind.body.tenant.id)).toMatchObject({
      country: "IN",
      currency: "INR",
      timezone: "Asia/Kolkata",
      tax: [{ name: "GST 18%", rate: "18.0000", is_inclusive: true }],
    });
  });

  it("a country or currency picked at sign-up wins over the time zone", async () => {
    const r = await signUp({ country: "in", timezone: "America/Toronto" });
    expect(await salonOf(r.body.tenant.id)).toMatchObject({
      country: "IN",
      currency: "INR",
      timezone: "America/Toronto",
    });
    const usd = await signUp({ currency: "usd" });
    expect(await salonOf(usd.body.tenant.id)).toMatchObject({ country: "CA", currency: "USD" });
  });

  it("a second salon made later follows the same rules", async () => {
    const r = await signUp({ timezone: "Asia/Kolkata" });
    const s = await login(h, r.body.user.email as string);
    const created = await call(h, "POST", "/tenants", {
      token: s.body.accessToken,
      body: { businessName: "Second Chair" },
    });
    expect(created.status).toBe(201);
    expect(await salonOf(created.body.tenant.id)).toMatchObject({
      country: "CA",
      currency: "CAD",
      timezone: "America/Toronto",
      tax: [],
    });
  });
});
