import { call, type Harness, register } from "./support";

/** A weekday at least two days ahead: new salons open Monday–Saturday 10:00–20:00, closed on Sunday. */
export function nextWeekday(weekday: number, minDaysAhead = 2): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + minDaysAhead);
  while (d.getUTCDay() !== weekday) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

export interface Salon {
  token: string;
  tenantId: string;
  staff: string[];
  svc: Record<string, string>;
}

/** A salon with two stylists who both do a 30-minute cut and a 60-minute colour (15 min clean-up after it), and a group class for 2. */
export async function salonIn(h: Harness, over: Record<string, unknown> = {}): Promise<Salon> {
  const o = await register(h, over);
  const token = o.token;
  const tenantId = (
    await h.owner.query(
      "SELECT tenant_id FROM memberships m JOIN users u ON u.id = m.user_id WHERE u.email = $1",
      [o.email],
    )
  ).rows[0].tenant_id as string;
  const svc: Record<string, string> = {};
  for (const [key, body] of Object.entries({
    cut: { name: "Cut", durationMin: 30, price: "500" },
    colour: { name: "Colour", durationMin: 60, bufferAfterMin: 15, price: "2000" },
    yoga: { name: "Group class", durationMin: 60, price: "300", capacity: 2 },
  })) {
    const r = await call(h, "POST", "/services", { token, body });
    if (r.status !== 201) throw new Error(`service: ${r.status} ${JSON.stringify(r.body)}`);
    svc[key] = r.body.id;
  }
  const staff: string[] = [];
  for (const name of ["Asha", "Bela"]) {
    const s = await call(h, "POST", "/staff", { token, body: { name } });
    staff.push(s.body.id);
    const put = await call(h, "PUT", `/staff/${s.body.id}/services`, {
      token,
      body: {
        services: [
          { serviceId: svc.cut },
          { serviceId: svc.colour, priceOverride: name === "Bela" ? "2500" : null },
          { serviceId: svc.yoga },
        ],
      },
    });
    if (put.status !== 200)
      throw new Error(`staff services: ${put.status} ${JSON.stringify(put.body)}`);
  }
  return { token, tenantId, staff, svc };
}

/** A local wall time as an ISO instant (India by default). */
export const at = (date: string, hhmm: string, offset = "+05:30") =>
  new Date(`${date}T${hhmm}:00${offset}`).toISOString();

export const slotsIn =
  (h: () => Harness) =>
  (s: Salon, query: string, token = s.token) =>
    call(h(), "GET", `/availability?${query}`, { token });

export const bookIn =
  (h: () => Harness) =>
  (s: Salon, body: Record<string, unknown>, opts: { token?: string; key?: string } = {}) =>
    call(h(), "POST", "/appointments", {
      token: opts.token ?? s.token,
      body,
      headers: opts.key ? { "idempotency-key": opts.key } : {},
    });
