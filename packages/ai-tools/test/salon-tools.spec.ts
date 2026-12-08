import { salonTools, type SalonPort, ToolRegistry } from "../src";

const S1 = "11111111-1111-4111-8111-111111111111";
const ST = "22222222-2222-4222-8222-222222222222";
function port(over: Partial<SalonPort> = {}) {
  const calls: unknown[] = [];
  const p: SalonPort = {
    services: async () => ({ currency: "CAD", allowAnyStaff: true, services: [{ id: S1, name: "Cut", durationMin: 30, price: "40.00", staff: [{ id: ST, name: "Asha" }] }] }),
    times: async (d) => (calls.push(["times", d]), { date: d.date, times: [{ startsAt: "2026-12-15T15:00:00.000Z", time: "10:00" }] }),
    book: async (d) => (calls.push(["book", d]), { ref: "AB12CD", status: "confirmed", when: "Tue 15 Dec, 10:00", services: "Cut", staff: "Asha", manageUrl: "https://book.test/manage/AB12CD?token=t" }),
    bookings: async () => [],
    cancel: async (ref) => (calls.push(["cancel", ref]), { result: ref === "AB12CD" ? "cancelled" : "not_found" }),
    info: async () => ({ name: "Salon" }),
    handoff: async (reason) => void calls.push(["handoff", reason]),
    ...over,
  };
  return { p, calls, r: new ToolRegistry(salonTools(p)) };
}

describe("salon tools", () => {
  it("offers the seven tools, none of which takes a salon or client id", () => {
    const { r } = port();
    expect(r.names()).toEqual(["list_services", "check_availability", "book_appointment", "my_appointments", "cancel_appointment", "salon_info", "talk_to_human"]);
    for (const t of r.forModel()) {
      expect(Object.keys(t.parameters.properties).filter((k) => /tenant|salon|client/i.test(k))).toEqual([]);
      expect(t.parameters.additionalProperties).toBe(false);
    }
  });

  it("times and booking pass the choice through; a made-up time or id is refused before the port", async () => {
    const { r, calls } = port();
    expect(await r.run("check_availability", { service_ids: [S1], staff_id: "any", date: "2026-12-15" }, null)).toMatchObject({ success: true, data: { times: [{ starts_at: "2026-12-15T15:00:00.000Z", time: "10:00" }] } });
    expect(await r.run("book_appointment", { service_ids: [S1], staff_id: ST, starts_at: "2026-12-15T15:00:00.000Z", name: "Nina" }, null)).toMatchObject({ success: true, data: { ref: "AB12CD", manage_link: expect.stringContaining("/manage/AB12CD") } });
    expect((await r.run("book_appointment", { service_ids: ["cut"], staff_id: ST, starts_at: "tomorrow 5pm" }, null)).success).toBe(false);
    expect((await r.run("book_appointment", { service_ids: [S1], staff_id: ST, starts_at: "2026-12-15T15:00:00.000Z", tenant_id: S1 }, null)).success).toBe(false);
    expect(calls).toEqual([["times", { serviceIds: [S1], staffId: "any", date: "2026-12-15" }], ["book", { serviceIds: [S1], staffId: ST, startsAt: "2026-12-15T15:00:00.000Z", name: "Nina" }]]);
  });

  it("a booking the salon's rules refuse comes back as a failed result with the reason", async () => {
    const { r } = port({ book: async () => Promise.reject(new Error("That time was just taken")) });
    expect(await r.run("book_appointment", { service_ids: [S1], staff_id: ST, starts_at: "2026-12-15T15:00:00.000Z" }, null)).toEqual({ success: false, message: "That time was just taken" });
  });

  it("cancel takes the reference in any case and says why it couldn't", async () => {
    const { r } = port();
    expect(await r.run("cancel_appointment", { ref: "ab12cd" }, null)).toMatchObject({ success: true, message: "Cancelled" });
    expect(await r.run("cancel_appointment", { ref: "ZZ99ZZ" }, null)).toMatchObject({ success: false, data: { result: "not_found" } });
  });

  it("talk_to_human hands the chat over with the reason", async () => {
    const { r, calls } = port();
    expect((await r.run("talk_to_human", { reason: "wants a refund" }, null)).success).toBe(true);
    expect(calls).toEqual([["handoff", "wants a refund"]]);
  });
});
