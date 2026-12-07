// Phase 8 sales tax set-up (PLAN.md §0 "Sales tax"): tax rates made of parts (GST + QST on one receipt), a separate
// default for products, a branch's province, and the province presets that fill all this in for a Canadian salon.
import { expectIsolated } from "./isolation";
import { call, type Harness, joinAs, openHarness, register } from "./support";

let h: Harness;
beforeAll(async () => {
  h = await openHarness();
});
afterAll(() => h.close());

const canada = () => register(h, { timezone: "America/Toronto" });
const q = async (sql: string, params: unknown[]) => (await h.owner.query(sql, params)).rows;
type Rate = { id: string; name: string; rate: string; components: { code: string; name: string; rate: string }[]; isInclusive: boolean; isDefault: boolean; isProductDefault: boolean };
const rates = async (token: string) => (await call(h, "GET", "/tax-rates", { token })).body.data as Rate[];
const mainBranch = async (token: string) => (await call(h, "GET", "/branches", { token })).body.data[0] as { id: string; region: string | null };
const QC = [
  { code: "GST", name: "GST", rate: "5" },
  { code: "QST", name: "QST", rate: "9.975" },
];

describe("tax rates made of parts", () => {
  it("the rate is the sum of its parts; a plain rate is one part; both read back the same way", async () => {
    const o = await canada();
    const r = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "GST + QST", components: QC, isInclusive: false } });
    expect(r.status).toBe(201);
    expect(r.body).toMatchObject({ name: "GST + QST", rate: "14.975", components: QC, isInclusive: false, isDefault: false, isProductDefault: false });
    const plain = (await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "HST", rate: "13.0" } })).body;
    expect(plain.components).toEqual([{ code: "TAX", name: "HST", rate: "13" }]);
    // Given with the parts, the rate must match them.
    const given = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "x", rate: "14.975", components: QC } });
    expect(given.status).toBe(201);
    const lower = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "x", components: [{ code: "gst", name: "GST", rate: "5" }] } });
    expect(lower.body.components[0].code).toBe("GST");
  });

  it("bad parts are field errors", async () => {
    const o = await canada();
    const bad = async (body: Record<string, unknown>) => {
      const r = await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "x", ...body } });
      expect(r.status).toBe(400);
      return r.body.error.fields as Record<string, string[]>;
    };
    expect(await bad({ rate: "15", components: QC })).toEqual({ rate: ["The parts add up to 14.975 %"] });
    expect(await bad({ components: [QC[0], QC[0]] })).toEqual({ "components.1.code": ["Each part needs its own code"] });
    expect(await bad({ components: [{ code: "A", name: "A", rate: "60" }, { code: "B", name: "B", rate: "50" }] })).toEqual({ components: ["The parts add up to more than 100 %"] });
    expect(await bad({ components: ["A", "B", "C", "D"].map((code) => ({ code, name: code, rate: "1" })) })).toEqual({ components: ["At most 3 parts"] });
    expect(await bad({ components: [{ code: "1X", name: "x", rate: "5" }] })).toEqual({ "components.0.code": ["Letters and digits, up to 8"] });
    expect(await bad({ components: [{ code: "GST", name: "", rate: "5.12345" }] })).toEqual({ "components.0.name": ["Required"], "components.0.rate": ["Up to 4 decimals"] });
    expect(await bad({})).toEqual({ rate: ["Required"] });
  });

  it("a rate with parts changes through its parts; replacing or clearing the parts moves the rate", async () => {
    const o = await canada();
    const t = (await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "GST + QST", components: QC } })).body as Rate;
    const r = await call(h, "PATCH", `/tax-rates/${t.id}`, { token: o.token, body: { rate: "15" } });
    expect(r.status).toBe(400);
    expect(r.body.error.fields).toEqual({ rate: ["This rate is made of parts: change the parts instead"] });
    expect((await call(h, "PATCH", `/tax-rates/${t.id}`, { token: o.token, body: { rate: "14.975" } })).status).toBe(200);
    const moved = await call(h, "PATCH", `/tax-rates/${t.id}`, { token: o.token, body: { components: [QC[0], { code: "PST", name: "PST", rate: "7" }] } });
    expect(moved.body).toMatchObject({ rate: "12", components: [QC[0], { code: "PST", name: "PST", rate: "7" }] });
    const single = await call(h, "PATCH", `/tax-rates/${t.id}`, { token: o.token, body: { components: [], rate: "5", name: "GST" } });
    expect(single.body).toMatchObject({ rate: "5", components: [{ code: "TAX", name: "GST", rate: "5" }] });
  });
});

describe("a default rate for products", () => {
  it("one at a time, also when four ask at once; removing it clears it", async () => {
    const o = await canada();
    const a = (await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "A", rate: "5", isProductDefault: true } })).body as Rate;
    const b = (await call(h, "POST", "/tax-rates", { token: o.token, body: { name: "B", rate: "12", isProductDefault: true } })).body as Rate;
    expect((await rates(o.token)).filter((r) => r.isProductDefault).map((r) => r.id)).toEqual([b.id]);
    // It's separate from the services default.
    await call(h, "PATCH", `/tax-rates/${a.id}`, { token: o.token, body: { isDefault: true } });
    expect((await rates(o.token)).map((r) => [r.name, r.isDefault, r.isProductDefault])).toEqual([
      ["A", true, false],
      ["B", false, true],
    ]);
    const made = await Promise.all(["C", "D", "E", "F"].map((name) => call(h, "POST", "/tax-rates", { token: o.token, body: { name, rate: "5", isProductDefault: true } })));
    expect(made.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const now = (await rates(o.token)).filter((r) => r.isProductDefault);
    expect(now).toHaveLength(1);
    expect((await call(h, "DELETE", `/tax-rates/${now[0]!.id}`, { token: o.token })).status).toBe(204);
    expect((await rates(o.token)).some((r) => r.isProductDefault)).toBe(false);
  });
});

describe("province presets (Canada)", () => {
  it("Ontario: one HST 13% rate, default for services and products; the main branch is put in Ontario; audited", async () => {
    const o = await canada();
    const r = await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "on" } });
    expect(r.status).toBe(200);
    expect(r.body.services).toBe(r.body.products);
    expect(r.body.data).toEqual([
      { id: r.body.services, name: "HST", rate: "13", components: [{ code: "HST", name: "HST", rate: "13" }], isInclusive: false, isDefault: true, isProductDefault: true },
    ]);
    expect((await mainBranch(o.token)).region).toBe("ON");
    // New services get it.
    const svc = await call(h, "POST", "/services", { token: o.token, body: { name: "Cut", durationMin: 30, price: "50" } });
    expect(svc.body.taxRateId).toBe(r.body.services);
    const audit = await q("SELECT diff FROM audit_logs WHERE tenant_id = $1 AND action = 'tax_rate.preset'", [o.body.tenant.id]);
    expect(audit).toEqual([{ diff: { province: "ON", provincialOnServices: false } }]);
  });

  it("Quebec: GST + QST on both; British Columbia: GST on services, GST + PST on products, or PST on both when asked", async () => {
    const qc = await canada();
    const r = (await call(h, "POST", "/tax-rates/presets", { token: qc.token, body: { province: "QC" } })).body;
    expect(r.data).toEqual([expect.objectContaining({ name: "GST + QST", rate: "14.975", components: [{ code: "GST", name: "GST", rate: "5" }, { code: "QST", name: "QST", rate: "9.975" }], isDefault: true, isProductDefault: true })]);

    const bc = await canada();
    const b = (await call(h, "POST", "/tax-rates/presets", { token: bc.token, body: { province: "BC" } })).body;
    expect(b.data.map((t: Rate) => [t.name, t.rate, t.isDefault, t.isProductDefault])).toEqual([
      ["GST", "5", true, false],
      ["GST + PST", "12", false, true],
    ]);
    const both = (await call(h, "POST", "/tax-rates/presets", { token: bc.token, body: { province: "BC", provincialOnServices: true } })).body;
    // The GST + PST rate is reused, not made again; the GST-only rate stays but is no longer a default (defaults list first).
    expect(both.services).toBe(b.products);
    expect(both.data.map((t: Rate) => [t.name, t.isDefault, t.isProductDefault])).toEqual([
      ["GST + PST", true, true],
      ["GST", false, false],
    ]);
  });

  it("applying twice makes nothing new; moving province keeps the old rates and the branch's province", async () => {
    const o = await canada();
    await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "NS" } });
    await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "NS" } });
    expect((await rates(o.token)).map((t) => [t.name, t.rate])).toEqual([["HST", "14"]]);
    const ab = (await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "AB" } })).body;
    expect(ab.data.map((t: Rate) => [t.name, t.rate, t.isDefault])).toEqual([
      ["GST", "5", true],
      ["HST", "14", false],
    ]);
    expect((await mainBranch(o.token)).region).toBe("NS");
  });

  it("only for Canadian salons and real provinces; managers may, the front desk may not, no token is 401", async () => {
    const india = await register(h);
    const r = await call(h, "POST", "/tax-rates/presets", { token: india.token, body: { province: "ON" } });
    expect(r.status).toBe(400);
    expect(r.body.error.fields).toEqual({ province: ["Province rates are for salons in Canada"] });
    const o = await canada();
    expect((await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "XX" } })).body.error.fields).toEqual({ province: ["Pick a province or territory"] });
    expect((await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "Ontario" } })).body.error.fields).toEqual({ province: ["Pick a province or territory"] });
    expect((await call(h, "POST", "/tax-rates/presets", { token: o.token, body: {} })).status).toBe(400);
    const desk = await joinAs(h, o.token, "receptionist");
    expect((await call(h, "POST", "/tax-rates/presets", { token: desk.token, body: { province: "ON" } })).status).toBe(403);
    const manager = await joinAs(h, o.token, "manager");
    expect((await call(h, "POST", "/tax-rates/presets", { token: manager.token, body: { province: "ON" } })).status).toBe(200);
    expect((await call(h, "POST", "/tax-rates/presets", { body: { province: "ON" } })).status).toBe(401);
    expect(await rates(india.token)).toEqual([expect.objectContaining({ name: "GST 18%" })]);
  });

  it("one salon's preset never touches another salon's rates or branches", async () => {
    const a = await canada();
    const b = await canada();
    await call(h, "POST", "/tax-rates/presets", { token: a.token, body: { province: "QC" } });
    expect(await rates(b.token)).toEqual([]);
    expect((await mainBranch(b.token)).region).toBeNull();
    const t = (await rates(a.token))[0]!;
    await expectIsolated(h, b.token, [
      { method: "PATCH", url: `/tax-rates/${t.id}`, body: { components: QC } },
      { method: "DELETE", url: `/tax-rates/${t.id}` },
    ]);
  });
});

describe("a branch's province or state", () => {
  it("Canadian branches take a province code; India takes a state code; empty clears it", async () => {
    const o = await canada();
    const main = await mainBranch(o.token);
    const set = (token: string, id: string, region: unknown) => call(h, "PATCH", `/branches/${id}`, { token, body: { region } });
    expect((await set(o.token, main.id, "qc")).body.region).toBe("QC");
    const bad = await set(o.token, main.id, "KA");
    expect(bad.status).toBe(400);
    expect(bad.body.error.fields).toEqual({ region: ["Pick a province or territory"] });
    expect((await set(o.token, main.id, "Quebec")).body.error.fields).toEqual({ region: ["Pick a province or state"] });
    expect((await set(o.token, main.id, "")).body.region).toBeNull();
    const made = await call(h, "POST", "/branches", { token: o.token, body: { name: "Laval", timezone: "America/Toronto", region: "QC" } });
    expect(made.body.region).toBe("QC");

    const india = await register(h);
    const im = await mainBranch(india.token);
    expect((await set(india.token, im.id, "KA")).body.region).toBe("KA");
    // A preset doesn't move a branch that already has its province.
    await set(o.token, main.id, "ON");
    await call(h, "POST", "/tax-rates/presets", { token: o.token, body: { province: "QC" } });
    expect((await mainBranch(o.token)).region).toBe("ON");
  });
});
