// Shared set-up for the Phase 6 browser tests: a salon in India with two stylists who both do a 30-minute cut.
import { expect, type Page } from "@playwright/test";
import { API, registerOwner, WEB } from "../support/session";

/** A Tuesday at least two days ahead (new salons open Monday–Saturday 10:00–20:00). */
export function nextTuesday(): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + 2);
  while (d.getUTCDay() !== 2) d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}
export const DAY = nextTuesday();
export const at = (hhmm: string) => new Date(`${DAY}T${hhmm}:00+05:30`).toISOString();

export interface Setup {
  token: string;
  staff: { asha: string; bela: string };
  cut: string;
}

export async function post<T = { id: string }>(
  page: Page,
  token: string,
  path: string,
  data: unknown,
  method = "post",
): Promise<T> {
  const r = await page.request.fetch(`${API}${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, origin: WEB },
    data,
  });
  expect(r.ok(), `${path}: ${await r.text()}`).toBeTruthy();
  return (await r.json()) as T;
}

/** A salon with two stylists who both do a 30-minute cut. */
export async function setup(page: Page): Promise<Setup> {
  const { token } = await registerOwner(page);
  const cut = (await post(page, token, "/services", { name: "Cut", durationMin: 30, price: "500" }))
    .id;
  const asha = (await post(page, token, "/staff", { name: "Asha" })).id;
  const bela = (await post(page, token, "/staff", { name: "Bela" })).id;
  for (const id of [asha, bela])
    await post(page, token, `/staff/${id}/services`, { services: [{ serviceId: cut }] }, "put");
  return { token, staff: { asha, bela }, cut };
}

export const book = (page: Page, s: Setup, staffId: string, hhmm: string) =>
  post<{ id: string }>(page, s.token, "/appointments", {
    serviceIds: [s.cut],
    staffId,
    startsAt: at(hhmm),
  });

export async function openDay(page: Page) {
  await page.goto(`${WEB}/calendar/${DAY}`);
  await expect(page.locator('main[data-view="calendar"]')).toBeVisible();
  await expect(page.getByRole("heading", { name: "Calendar", level: 1 })).toBeVisible();
}
