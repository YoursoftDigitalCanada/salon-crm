// Shared set-up for the Phase 7 browser tests: a salon in India with a cut and a colour, and two stylists.
import { expect, type Page } from "@playwright/test";
import { API, registerOwner, uniqueIp, WEB } from "../support/session";

export const BOOK = "http://localhost:4174";

/** A Tuesday at least two days ahead (new salons open Monday–Saturday 10:00–20:00). */
function nextTuesday(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
export const DAY = nextTuesday();
export const WEDNESDAY = new Date(Date.parse(`${DAY}T12:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
export const at = (hhmm: string, day = DAY) => new Date(`${day}T${hhmm}:00+05:30`).toISOString();

export interface Salon {
  token: string;
  slug: string;
  cut: string;
  colour: string;
  asha: string;
  bela: string;
}

export async function call<T = { id: string }>(page: Page, token: string, path: string, data?: unknown, method = "post"): Promise<T> {
  const r = await page.request.fetch(`${API}${path}`, { method, headers: { authorization: `Bearer ${token}`, origin: WEB }, data });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

export async function salon(page: Page, name = "Phase Seven Salon"): Promise<Salon> {
  const { token } = await registerOwner(page, { businessName: name });
  const cut = (await call(page, token, "/services", { name: "Cut", durationMin: 30, price: "500" })).id;
  const colour = (await call(page, token, "/services", { name: "Colour", durationMin: 60, price: "2000" })).id;
  const asha = (await call(page, token, "/staff", { name: "Asha", title: "Senior stylist" })).id;
  const bela = (await call(page, token, "/staff", { name: "Bela" })).id;
  for (const id of [asha, bela]) await call(page, token, `/staff/${id}/services`, { services: [{ serviceId: cut }, { serviceId: colour }] }, "put");
  const slug = (await call<{ slug: string }>(page, token, "/business", undefined, "get")).slug;
  return { token, slug, cut, colour, asha, bela };
}

let n = 0;
/** A different Indian mobile number each time. */
export const phone = () => `95${String(Date.now() % 1_000_000).padStart(6, "0")}${String(++n % 100).padStart(2, "0")}`;

/** Book through the public API, as the booking page would (each from its own address, so tests that book many
 * times don't use up the per-address booking limit the browser tests share). */
export async function bookPublic(page: Page, s: Salon, hhmm: string, over: Record<string, unknown> = {}) {
  const r = await page.request.post(`${API}/public/${s.slug}/bookings`, {
    headers: { origin: BOOK, "x-forwarded-for": uniqueIp() },
    data: { serviceIds: [s.cut], staffId: s.asha, startsAt: at(hhmm), firstName: "Ann", phone: phone(), ...over },
  });
  expect(r.status(), await r.text()).toBe(201);
  return (await r.json()) as { ref: string; manageUrl: string; status: string };
}

/** Change some booking rules (the API takes the whole set). */
export async function rules(page: Page, s: Salon, over: Record<string, unknown>) {
  const now = await call<Record<string, unknown>>(page, s.token, "/booking-settings", undefined, "get");
  const keep = ["slotIntervalMin", "minNoticeMin", "maxAdvanceDays", "allowAnyStaff", "autoConfirm", "cancelWindowH", "rescheduleWindowH", "depositMode", "depositValue", "requireOtp", "waitlistEnabled", "termsText"];
  await call(page, s.token, "/booking-settings", { ...Object.fromEntries(keep.map((k) => [k, now[k]])), ...over }, "put");
}

/** The salon's appointments on a day (India). */
export async function dayList(page: Page, s: Salon, day: string) {
  const from = `${day}T00:00:00+05:30`;
  const to = new Date(Date.parse(from) + 86_400_000).toISOString();
  const r = await call<{ appointments: { refCode: string; source: string; startsAt: string; items: { staffName: string }[] }[] }>(
    page,
    s.token,
    `/calendar?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`,
    undefined,
    "get",
  );
  return r.appointments;
}

/** A completed visit at `hhmm` (Cut, with Asha unless `over` says otherwise), rated through its manage link. */
export async function rated(page: Page, s: Salon, hhmm: string, rating: number, comment: string, publish = true, over: Record<string, unknown> = {}) {
  const b = await bookPublic(page, s, hhmm, { lastName: "Rao", ...over });
  const id = ((await dayList(page, s, DAY)) as unknown as { id: string; refCode: string }[]).find((a) => a.refCode === b.ref)!.id;
  await call(page, s.token, `/appointments/${id}/complete`, {});
  const token = new URL(b.manageUrl).searchParams.get("token")!;
  const r = await page.request.post(`${API}/public/${s.slug}/reviews`, {
    headers: { origin: BOOK, "x-forwarded-for": uniqueIp() },
    data: { ref: b.ref, token, rating, comment, publish },
  });
  expect(r.status(), await r.text()).toBe(201);
  return b;
}
